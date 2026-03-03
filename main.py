"""
main.py – Paperless-AI RAG service
===================================
Kubernetes-ready rewrite vs. previous version:

  • ChromaDB uses HTTP client (chromadb.HttpClient) connecting to a shared
    ChromaDB server pod instead of a local PersistentClient.  All RAG
    instances therefore share the same vector index.

  • No local file state: DOCUMENTS_FILE, BM25_FILE and STATE_FILE have been
    removed.  The BM25 index is rebuilt in-memory on startup; the system
    state is kept in-memory per-process (acceptable – RAG pods are stateless).

  • Configuration is read exclusively from environment variables (set via K8s
    Secrets / ConfigMaps).  The fallback to data/.env has been removed.

Required environment variables:
  PAPERLESS_API_URL      – e.g. http://paperless-ngx:8000/api
  PAPERLESS_API_TOKEN    – Paperless-ngx API token
  CHROMADB_HOST          – ChromaDB server hostname (default: chromadb)
  CHROMADB_PORT          – ChromaDB server port     (default: 8000)
"""

import os
import json
import logging
import hashlib
import traceback
import time
from datetime import datetime
from typing import List, Optional, Tuple

import numpy as np
import requests
import uvicorn
from fastapi import FastAPI, HTTPException, Depends, BackgroundTasks
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field
from tqdm import tqdm
import torch
from sentence_transformers import SentenceTransformer, CrossEncoder
import chromadb
from chromadb.utils import embedding_functions
from rank_bm25 import BM25Okapi
import nltk
from nltk.tokenize import word_tokenize
from nltk.corpus import stopwords

# ── Logging ────────────────────────────────────────────────────────────────────
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s',
    handlers=[logging.StreamHandler()]
)
logger = logging.getLogger("RAG")

# ── NLTK data ──────────────────────────────────────────────────────────────────
nltk.download('punkt',     quiet=True)
nltk.download('punkt_tab', quiet=True)
nltk.download('stopwords', quiet=True)

# ── Configuration ──────────────────────────────────────────────────────────────
EMBEDDING_MODEL_NAME   = "paraphrase-multilingual-MiniLM-L12-v2"
CROSS_ENCODER_MODEL_NAME = "cross-encoder/ms-marco-MiniLM-L-6-v2"
COLLECTION_NAME        = "documents"
BM25_WEIGHT            = 0.3
SEMANTIC_WEIGHT        = 0.7
MAX_RESULTS            = 20

CHROMA_HOST = os.getenv("CHROMADB_HOST", "chromadb")
CHROMA_PORT = int(os.getenv("CHROMADB_PORT", "8000"))

# ── Pydantic models ────────────────────────────────────────────────────────────

class IndexingStatus(BaseModel):
    running:         bool = False
    last_indexed:    Optional[str] = None
    documents_count: int = 0
    up_to_date:      bool = False
    message:         str = ""

class SystemStatus(BaseModel):
    server_up:        bool = True
    data_loaded:      bool = False
    index_ready:      bool = False
    chroma_ready:     bool = False
    bm25_ready:       bool = False
    indexing_status:  IndexingStatus = IndexingStatus()

class SearchRequest(BaseModel):
    query:       str
    from_date:   Optional[str] = None
    to_date:     Optional[str] = None
    correspondent: Optional[str] = None

class IndexingRequest(BaseModel):
    force:      bool = False
    background: bool = True

class AskQuestionRequest(BaseModel):
    question:    str
    max_sources: int = 5

class SearchResult(BaseModel):
    title:       str
    correspondent: str
    date:        str
    score:       float
    cross_score: float
    snippet:     str
    doc_id:      Optional[int] = None

# ── In-memory global state (per pod) ──────────────────────────────────────────

class GlobalState:
    def __init__(self):
        self.data_manager    = None
        self.search_engine   = None
        self.system_status   = SystemStatus()
        self.indexing_status = IndexingStatus()

global_state = GlobalState()

# ── Data Manager ───────────────────────────────────────────────────────────────

class DataManager:
    def __init__(self):
        # Accept multiple env var names for backward compatibility
        paperless_url = (
            os.getenv("PAPERLESS_API_URL") or
            os.getenv("PAPERLESS_URL") or
            os.getenv("PAPERLESS_NGX_URL") or
            os.getenv("PAPERLESS_HOST") or ""
        )
        # Strip trailing /api suffix if present
        if paperless_url.endswith("/api"):
            paperless_url = paperless_url[:-4]

        self.paperless_url   = paperless_url
        self.paperless_token = (
            os.getenv("PAPERLESS_API_TOKEN") or
            os.getenv("PAPERLESS_TOKEN") or
            os.getenv("PAPERLESS_APIKEY") or ""
        )

        if not self.paperless_url or not self.paperless_token:
            raise ValueError(
                "PAPERLESS_API_URL and PAPERLESS_API_TOKEN environment variables are required"
            )

        self.documents           = []
        self.indexed_document_ids = set()
        self.new_document_ids     = set()
        self.last_sync           = None
        self.is_initialized      = False
        self.chroma_initialized  = False
        self.collection          = None

        # ML models (lazy-init)
        self.sentence_transformer = None
        self.embedding_function   = None
        self.cross_encoder        = None
        self.chroma_client        = None

    def _headers(self):
        return {"Authorization": f"Token {self.paperless_token}"}

    def _compute_document_hash(self, doc):
        content = f"{doc['title']}{doc.get('content','')}{doc.get('correspondent','')}"
        return hashlib.sha256(content.encode()).hexdigest()

    def initialize_models(self):
        try:
            if self.sentence_transformer is None:
                logger.info("Loading sentence transformer model…")
                self.sentence_transformer = SentenceTransformer(EMBEDDING_MODEL_NAME)
            if self.embedding_function is None:
                self.embedding_function = embedding_functions.SentenceTransformerEmbeddingFunction(
                    model_name=EMBEDDING_MODEL_NAME
                )
            if self.cross_encoder is None:
                logger.info("Loading cross-encoder model…")
                self.cross_encoder = CrossEncoder(CROSS_ENCODER_MODEL_NAME)
            if self.chroma_client is None:
                logger.info(f"Connecting to ChromaDB at {CHROMA_HOST}:{CHROMA_PORT}…")
                self.chroma_client = chromadb.HttpClient(host=CHROMA_HOST, port=CHROMA_PORT)
                # Verify connectivity
                self.chroma_client.heartbeat()
                logger.info("ChromaDB connection established")
            self.is_initialized = True
            return True
        except Exception as e:
            logger.error(f"Error initializing models: {e}")
            self.is_initialized = False
            return False

    # ── Paperless API helpers ──────────────────────────────────────────────────

    def fetch_documents_from_api(self):
        logger.info(f"Fetching documents from Paperless API: {self.paperless_url}")
        documents = []
        page = 1
        while True:
            url = f"{self.paperless_url}/api/documents/?page={page}&page_size=100"
            try:
                resp = requests.get(url, headers=self._headers(), timeout=30)
                resp.raise_for_status()
                data = resp.json()
            except Exception as e:
                raise RuntimeError(f"Failed to fetch documents page {page}: {e}")

            results = data.get("results", [])
            documents.extend(results)
            if not data.get("next"):
                break
            page += 1

        processed = []
        for doc in tqdm(documents, desc="Processing documents"):
            content = doc.get("content") or ""
            if not content:
                try:
                    cr = requests.get(
                        f"{self.paperless_url}/api/documents/{doc['id']}/download/txt/",
                        headers=self._headers(), timeout=30
                    )
                    if cr.status_code == 200:
                        content = cr.text
                except Exception:
                    pass

            correspondent = ""
            if doc.get("correspondent"):
                try:
                    cr = requests.get(
                        f"{self.paperless_url}/api/correspondents/{doc['correspondent']}/",
                        headers=self._headers(), timeout=10
                    )
                    if cr.status_code == 200:
                        correspondent = cr.json().get("name", "")
                except Exception:
                    pass

            tags = []
            for tag_id in (doc.get("tags") or []):
                try:
                    tr = requests.get(
                        f"{self.paperless_url}/api/tags/{tag_id}/",
                        headers=self._headers(), timeout=10
                    )
                    if tr.status_code == 200:
                        tags.append(tr.json().get("name", ""))
                except Exception:
                    pass

            pdoc = {
                "id":           doc.get("id"),
                "title":        doc.get("title", ""),
                "content":      content,
                "correspondent": correspondent,
                "created":      doc.get("created_date", doc.get("created", "")),
                "tags":         tags,
                "last_updated": doc.get("modified", ""),
            }
            pdoc["hash"] = self._compute_document_hash(pdoc)
            processed.append(pdoc)

        return processed

    def load_documents(self, force_refresh=False, check_new=False):
        """Fetch all documents from Paperless (in-memory only, no local file)."""
        if self.documents and not force_refresh and not check_new:
            return self.documents

        if check_new and self.documents and not force_refresh:
            # Just check for new documents without full refresh
            new = self._check_for_new_documents()
            if new:
                self.documents.extend(new)
        else:
            self.documents = self.fetch_documents_from_api()
            self.indexed_document_ids = {d["id"] for d in self.documents}
            self.new_document_ids     = self.indexed_document_ids.copy()

        self.last_sync = datetime.now().isoformat()
        global_state.system_status.data_loaded = True
        global_state.indexing_status.documents_count = len(self.documents)
        global_state.indexing_status.last_indexed    = self.last_sync
        return self.documents

    def check_for_updates(self) -> Tuple[bool, str]:
        try:
            url  = f"{self.paperless_url}/api/documents/?page=1&page_size=10"
            resp = requests.get(url, headers=self._headers(), timeout=10)
            if resp.status_code != 200:
                return False, f"API error: {resp.status_code}"
            results = resp.json().get("results", [])
            if not results:
                return False, "No documents found"
            newest_id = results[0].get("id")
            if newest_id in self.indexed_document_ids:
                return False, "No new documents detected"
            return True, "New documents detected"
        except Exception as e:
            return False, f"Error: {e}"

    def _check_for_new_documents(self):
        try:
            api_docs = self.fetch_documents_from_api()
            new_docs = []
            self.new_document_ids.clear()
            for doc in api_docs:
                if doc["id"] not in self.indexed_document_ids:
                    new_docs.append(doc)
                    self.new_document_ids.add(doc["id"])
                    self.indexed_document_ids.add(doc["id"])
            logger.info(f"Found {len(new_docs)} new documents")
            return new_docs
        except Exception as e:
            logger.error(f"Error checking for new documents: {e}")
            return []

    def setup_chroma_collection(self, force_update=False):
        if not self.is_initialized:
            if not self.initialize_models():
                return None

        try:
            existing = [c.name for c in self.chroma_client.list_collections()]
            collection_exists = COLLECTION_NAME in existing

            if collection_exists and not force_update:
                collection = self.chroma_client.get_collection(
                    name=COLLECTION_NAME,
                    embedding_function=self.embedding_function
                )
                count = collection.count()
                logger.info(f"ChromaDB collection '{COLLECTION_NAME}' has {count} documents")

                if count == 0 and self.documents:
                    logger.warning("Empty collection with documents present – forcing rebuild")
                    force_update = True
                elif self.new_document_ids:
                    new_docs = [d for d in self.documents if d["id"] in self.new_document_ids]
                    if new_docs:
                        self._add_documents_to_chroma(collection, new_docs)
                    self.collection = collection
                    self.chroma_initialized = True
                    global_state.system_status.chroma_ready = True
                    return collection
                else:
                    self.collection = collection
                    self.chroma_initialized = True
                    global_state.system_status.chroma_ready = True
                    return collection

            if force_update and collection_exists:
                self.chroma_client.delete_collection(COLLECTION_NAME)

            collection = self.chroma_client.create_collection(
                name=COLLECTION_NAME,
                embedding_function=self.embedding_function
            )
            if not self.documents:
                self.load_documents()
            self._add_documents_to_chroma(collection, self.documents)

            self.collection = collection
            self.chroma_initialized = True
            global_state.system_status.chroma_ready = True
            return collection

        except Exception as e:
            logger.error(f"Error setting up ChromaDB collection: {e}")
            logger.error(traceback.format_exc())
            global_state.system_status.chroma_ready = False
            self.chroma_initialized = False
            raise

    def _add_documents_to_chroma(self, collection, documents, batch_size=100):
        total = len(documents)
        for i in range(0, total, batch_size):
            batch = documents[i:i+batch_size]
            collection.upsert(
                ids=[str(d["id"]) for d in batch],
                documents=[f"{d['title']} {d['correspondent']} {d['content']}" for d in batch],
                metadatas=[{
                    "title":         d["title"],
                    "correspondent": d["correspondent"],
                    "created":       d["created"],
                    "tags":          ", ".join(d["tags"]),
                    "hash":          d["hash"],
                } for d in batch]
            )
        logger.info(f"Upserted {total} documents to ChromaDB")


# ── Search Engine ──────────────────────────────────────────────────────────────

class SearchEngine:
    def __init__(self, data_manager: DataManager):
        self.data_manager     = data_manager
        self.collection       = None
        self.documents        = None
        self.bm25             = None
        self.tokenized_corpus = None
        self.is_initialized   = False
        self.bm25_initialized = False

    def initialize(self, force_update=False):
        try:
            if not self.data_manager.documents:
                self.documents = self.data_manager.load_documents()
            else:
                self.documents = self.data_manager.documents

            if not self.documents:
                logger.error("No documents to index")
                return False

            if not self.data_manager.chroma_initialized or force_update:
                self.collection = self.data_manager.setup_chroma_collection(force_update)
            else:
                self.collection = self.data_manager.collection

            # Build BM25 in memory (no pickle file needed)
            self._setup_bm25()

            if self.validate_state():
                self.is_initialized = True
                global_state.system_status.index_ready = True
                logger.info("Search engine ready")
                return True

            logger.error("Search engine validation failed")
            return False

        except Exception as e:
            logger.error(f"Error initializing search engine: {e}")
            logger.error(traceback.format_exc())
            self.is_initialized = False
            global_state.system_status.index_ready = False
            return False

    def validate_state(self):
        ok = True
        if not self.documents:
            logger.error("Documents not loaded"); ok = False
        if not self.collection:
            logger.error("ChromaDB collection missing"); ok = False
        if not self.bm25 or not self.tokenized_corpus:
            logger.error("BM25 not initialised"); ok = False
        if ok:
            self.is_initialized   = True
            self.bm25_initialized = True
            global_state.system_status.index_ready = True
            global_state.system_status.bm25_ready  = True
        return ok

    def _setup_bm25(self):
        if not self.documents:
            return False
        try:
            stop_words = set()
            for lang in ['english', 'german', 'french', 'spanish']:
                try:
                    stop_words |= set(stopwords.words(lang))
                except Exception:
                    pass

            self.tokenized_corpus = []
            for doc in self.documents:
                text   = f"{doc['title']} {doc['correspondent']} {doc.get('content','')}"
                tokens = word_tokenize(text.lower())
                tokens = [t for t in tokens if t.isalnum() and t not in stop_words]
                self.tokenized_corpus.append(tokens)

            self.bm25 = BM25Okapi(self.tokenized_corpus)
            self.bm25_initialized = True
            global_state.system_status.bm25_ready = True
            logger.info(f"BM25 index built for {len(self.tokenized_corpus)} documents")
            return True
        except Exception as e:
            logger.error(f"Error setting up BM25: {e}")
            self.bm25_initialized = False
            global_state.system_status.bm25_ready = False
            return False

    def search(self, request: SearchRequest) -> List[SearchResult]:
        if not self.is_initialized:
            raise RuntimeError("Search engine not initialised")

        query  = request.query
        n_top  = min(MAX_RESULTS, len(self.documents))
        n_sem  = min(20, len(self.documents))

        # ── BM25 ──────────────────────────────────────────────────────────────
        stop_words = set()
        for lang in ['english', 'german', 'french', 'spanish']:
            try:
                stop_words |= set(stopwords.words(lang))
            except Exception:
                pass
        query_tokens  = [t for t in word_tokenize(query.lower()) if t.isalnum() and t not in stop_words]
        bm25_scores   = self.bm25.get_scores(query_tokens) if query_tokens else np.zeros(len(self.documents))
        bm25_top_idx  = np.argsort(bm25_scores)[::-1][:n_top]

        # ── Semantic ──────────────────────────────────────────────────────────
        chroma_results = self.collection.query(
            query_texts=[query],
            n_results=n_sem,
            include=["documents", "metadatas", "distances"]
        )

        # Build combined candidate set
        candidates = {}
        for idx in bm25_top_idx:
            doc = self.documents[idx]
            key = str(doc["id"])
            candidates[key] = {
                "doc":       doc,
                "bm25_score": float(bm25_scores[idx]),
                "sem_score":  0.0,
            }

        chroma_ids  = chroma_results.get("ids",       [[]])[0]
        chroma_dist = chroma_results.get("distances", [[]])[0]
        chroma_meta = chroma_results.get("metadatas", [[]])[0]

        for cid, dist, meta in zip(chroma_ids, chroma_dist, chroma_meta):
            sem_score = 1.0 - float(dist)
            if cid not in candidates:
                doc = next((d for d in self.documents if str(d["id"]) == cid), None)
                if doc:
                    candidates[cid] = {"doc": doc, "bm25_score": 0.0, "sem_score": sem_score}
            else:
                candidates[cid]["sem_score"] = sem_score

        # Normalise BM25 scores to [0, 1]
        if candidates:
            max_bm25 = max(v["bm25_score"] for v in candidates.values()) or 1.0
            for v in candidates.values():
                v["bm25_score"] /= max_bm25

        # Combined score
        for v in candidates.values():
            v["combined"] = BM25_WEIGHT * v["bm25_score"] + SEMANTIC_WEIGHT * v["sem_score"]

        top_cands = sorted(candidates.values(), key=lambda x: x["combined"], reverse=True)[:n_top]

        if not top_cands:
            return []

        # ── Cross-encoder reranking ───────────────────────────────────────────
        pairs = [(query, f"{c['doc']['title']} {c['doc'].get('content','')[:512]}") for c in top_cands]
        cross_scores = self.data_manager.cross_encoder.predict(pairs)

        results = []
        for cand, cross_score in zip(top_cands, cross_scores):
            doc     = cand["doc"]
            snippet = (doc.get("content") or "")[:300].replace("\n", " ")

            # Optional date/correspondent filters
            if request.from_date and doc.get("created", "") < request.from_date:
                continue
            if request.to_date   and doc.get("created", "") > request.to_date:
                continue
            if request.correspondent and request.correspondent.lower() not in (doc.get("correspondent") or "").lower():
                continue

            results.append(SearchResult(
                title=doc["title"],
                correspondent=doc.get("correspondent", ""),
                date=doc.get("created", ""),
                score=cand["combined"],
                cross_score=float(cross_score),
                snippet=snippet,
                doc_id=doc.get("id"),
            ))

        results.sort(key=lambda r: r.cross_score, reverse=True)
        return results[:n_top]


# ── FastAPI application ────────────────────────────────────────────────────────

app = FastAPI(title="Paperless-AI RAG Service")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

def get_search_engine() -> SearchEngine:
    if not global_state.search_engine or not global_state.search_engine.is_initialized:
        raise HTTPException(status_code=503, detail="Search engine not initialised. Call /initialize first.")
    return global_state.search_engine


def run_indexing(force: bool = False, check_new: bool = False):
    if global_state.indexing_status.running:
        return
    global_state.indexing_status.running = True
    global_state.indexing_status.message = "Indexing in progress…"
    try:
        if not global_state.data_manager:
            global_state.data_manager = DataManager()
        if not global_state.data_manager.is_initialized:
            global_state.data_manager.initialize_models()

        global_state.data_manager.load_documents(force_refresh=force, check_new=check_new)

        if not global_state.search_engine:
            global_state.search_engine = SearchEngine(global_state.data_manager)
        global_state.search_engine.initialize(force_update=force)

        global_state.indexing_status.documents_count = len(global_state.data_manager.documents)
        global_state.indexing_status.last_indexed    = datetime.now().isoformat()
        global_state.indexing_status.up_to_date      = True
        global_state.indexing_status.message         = "Indexing completed"
    except Exception as e:
        logger.error(f"Indexing error: {e}")
        global_state.indexing_status.message = f"Indexing error: {e}"
    finally:
        global_state.indexing_status.running = False


@app.on_event("startup")
async def on_startup():
    """Initialise DataManager and SearchEngine on pod startup."""
    try:
        global_state.data_manager = DataManager()
        global_state.search_engine = SearchEngine(global_state.data_manager)
        logger.info("DataManager and SearchEngine created (models not yet loaded)")
    except Exception as e:
        logger.error(f"Startup error: {e}")


# ── Endpoints ──────────────────────────────────────────────────────────────────

@app.get("/status")
async def get_status():
    global_state.system_status.indexing_status = global_state.indexing_status
    if global_state.data_manager and global_state.data_manager.documents:
        global_state.indexing_status.documents_count = len(global_state.data_manager.documents)
    return {
        **global_state.system_status.dict(),
        "ai_status": "ok",
    }

@app.get("/indexing/status", response_model=IndexingStatus)
async def get_indexing_status():
    return global_state.indexing_status

@app.post("/indexing/check")
async def check_for_updates():
    if global_state.indexing_status.running:
        return {"status": "running", "message": "Indexing already in progress"}
    needs_update, message = global_state.data_manager.check_for_updates()
    return {"needs_update": needs_update, "message": message}

@app.post("/indexing/start")
async def start_indexing(request: IndexingRequest, background_tasks: BackgroundTasks):
    if global_state.indexing_status.running:
        return {"status": "running", "message": "Indexing already in progress"}
    if not global_state.data_manager.is_initialized:
        global_state.data_manager.initialize_models()
    if request.background:
        background_tasks.add_task(run_indexing, request.force, False)
        return {"status": "started", "message": "Indexing started in background"}
    run_indexing(request.force, False)
    return {"status": "completed", "message": "Indexing completed"}

@app.post("/initialize")
async def initialize_system(
    force: bool = False,
    background: bool = True,
    background_tasks: BackgroundTasks = None
):
    if global_state.indexing_status.running:
        return {"status": "running", "message": "Already indexing"}
    if not global_state.data_manager.is_initialized:
        global_state.data_manager.initialize_models()
    if background and background_tasks:
        background_tasks.add_task(run_indexing, force, False)
        return {"status": "initializing", "message": "Initialization started in background"}
    run_indexing(force, False)
    return {
        "status": "initialized",
        "message": "System initialized",
        "data_loaded":  global_state.system_status.data_loaded,
        "index_ready":  global_state.system_status.index_ready,
    }

@app.post("/search", response_model=List[SearchResult])
async def search_documents(request: SearchRequest, se: SearchEngine = Depends(get_search_engine)):
    try:
        return se.search(request)
    except Exception as e:
        logger.error(f"Search error: {e}")
        raise HTTPException(status_code=500, detail=str(e))

@app.post("/context")
async def get_context(request: AskQuestionRequest, se: SearchEngine = Depends(get_search_engine)):
    try:
        results = se.search(SearchRequest(query=request.question))
        if not results:
            return {"context": "No relevant documents found.", "sources": [], "query": request.question}
        max_src = min(request.max_sources, len(results))
        context = ""
        sources = []
        for i, r in enumerate(results[:max_src]):
            context += f"Document {i+1}: {r.title}\n{r.snippet}\n\n"
            sources.append({
                "title": r.title, "correspondent": r.correspondent,
                "date": r.date, "snippet": r.snippet, "doc_id": r.doc_id,
            })
        return {"context": context, "sources": sources, "query": request.question}
    except Exception as e:
        logger.error(f"Context error: {e}")
        raise HTTPException(status_code=500, detail=str(e))

@app.post("/check_health")
async def check_health():
    issues = []
    dm = global_state.data_manager
    se = global_state.search_engine
    if not dm or not dm.is_initialized:
        issues.append("DataManager not initialised")
    if not se or not se.is_initialized:
        issues.append("SearchEngine not initialised")
    if dm and dm.documents is not None and len(dm.documents) == 0:
        issues.append("No documents loaded")
    if se and se.collection:
        try:
            cnt = se.collection.count()
            if cnt == 0:
                issues.append("ChromaDB collection is empty")
        except Exception as e:
            issues.append(f"ChromaDB error: {e}")
    overall = "healthy" if not issues else ("warning" if len(issues) <= 2 else "critical")
    return {
        "overall_status":    overall,
        "issues":            issues,
        "documents_loaded":  bool(dm and dm.documents),
        "document_count":    len(dm.documents) if dm and dm.documents else 0,
        "chroma_ready":      global_state.system_status.chroma_ready,
        "bm25_ready":        global_state.system_status.bm25_ready,
        "index_ready":       global_state.system_status.index_ready,
    }


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="Paperless-AI RAG service")
    parser.add_argument("--port",        type=int, default=8000)
    parser.add_argument("--host",        type=str, default="0.0.0.0")
    parser.add_argument("--initialize",  action="store_true", help="Run indexing on startup")
    parser.add_argument("--force-refresh", action="store_true")
    args = parser.parse_args()

    if args.initialize:
        @app.on_event("startup")
        async def auto_init():
            time.sleep(1)
            run_indexing(args.force_refresh, False)

    uvicorn.run("main:app", host=args.host, port=args.port, reload=False)
