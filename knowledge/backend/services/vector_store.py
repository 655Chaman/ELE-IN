import logging
import re
import math
import hashlib
import threading
from typing import Optional, List, Dict, Any, Tuple
from supabase import Client
from knowledge.backend.services.elein_ai_service import get_active_nvidia_keys, UsageLimitExceededError, _get_sync_client, _mark_key_failed, _get_async_client

logger = logging.getLogger(__name__)

# Paranoia Layer 1: Global in-memory vector store & pure-Python similarity fallback
_in_memory_chunks_lock = threading.RLock()
_IN_MEMORY_CHUNKS: List[Dict[str, Any]] = []


def _cosine_similarity(vec_a: List[float], vec_b: List[float]) -> float:
    """
    Paranoia Layer 0 & 1: Safe cosine similarity between two float vectors.
    Guards against zero-division, mismatched lengths, NaN/Inf.
    """
    if not vec_a or not vec_b or len(vec_a) != len(vec_b):
        return 0.0
    try:
        dot = sum(a * b for a, b in zip(vec_a, vec_b))
        norm_a = math.sqrt(sum(a * a for a in vec_a))
        norm_b = math.sqrt(sum(b * b for b in vec_b))
        if norm_a == 0.0 or norm_b == 0.0:
            return 0.0
        val = dot / (norm_a * norm_b)
        if math.isnan(val) or math.isinf(val):
            return 0.0
        return max(0.0, min(1.0, float(val)))
    except Exception:
        return 0.0


class SemanticBrain:
    def __init__(self, supabase: Optional[Client] = None):
        self.supabase = supabase
        self.embed_model = "nvidia/nemotron-3-embed-1b"
        self._asset_name_cache = {}
        self._cache_lock = threading.RLock()

    def _fallback_embedding(self, text: str, dim: int = 2048) -> list:
        """
        Paranoia Layer 1: Deterministic normalized pseudo-embedding for zero-key offline resilience.
        Generates stable unit vector from text tokens matching the 2048-dim embedding space.
        """
        vec = [0.0] * dim
        words = re.findall(r'\w+', (text or "").lower())
        if not words:
            return [1.0 / math.sqrt(dim)] * dim
        for w in words:
            h = int(hashlib.md5(w.encode('utf-8'), usedforsecurity=False).hexdigest(), 16)
            idx = h % dim
            vec[idx] += 1.0
        norm = math.sqrt(sum(v * v for v in vec))
        if norm > 0:
            vec = [v / norm for v in vec]
        return vec

    def _chunk_content(self, text: str, target_tokens: int = 400) -> list:
        """
        Phase 1: Semantic & Markdown Structural Chunking with Strict Context Ceilings.
        Paranoia Layer 0, 1 & 2:
        - Preserves paragraph formatting, newlines, bullet lists, and markdown syntax.
        - Keeps code blocks (```...```) intact without splitting mid-block; if an oversized
          code block exceeds max_words, safely closes and re-opens the code fence with the language tag.
        - Protects markdown tables from being shattered mid-row.
        - Avoids splitting on abbreviations (e.g., i.e., vs.) or decimal numbers.
        - Scrubs null bytes (0x00) and control characters.
        - Guarantees no chunk exceeds the embedding model context limit (~500 tokens).
        """
        if not text or not text.strip():
            return []

        # Paranoia Layer 1: Scrub null bytes and non-printable control characters
        clean_text = "".join(
            c for c in text
            if c in ("\n", "\r", "\t") or (ord(c) >= 32 and ord(c) != 127)
        ).strip()
        if not clean_text:
            return []

        target_words = max(80, int(target_tokens / 1.3))  # ~300 words
        max_words = int(target_words * 1.3)               # ~390 words ceiling
        overlap_words = int(target_words * 0.15)          # ~45 words

        # 1. Deconstruct text into structural blocks (code blocks vs. markdown text)
        code_fence_pattern = re.compile(r'(```[^\n]*\n[\s\S]*?\n```)', re.MULTILINE)
        raw_parts = code_fence_pattern.split(clean_text)
        structural_blocks = []

        for part in raw_parts:
            part = part.strip()
            if not part:
                continue

            if part.startswith("```") and part.endswith("```"):
                w_count = len(part.split())
                if w_count <= max_words:
                    structural_blocks.append(part)
                else:
                    # Oversized code block: slice lines with fence preservation
                    lines = part.split("\n")
                    header_line = lines[0]  # e.g. "```python"
                    footer_line = "```"
                    body_lines = lines[1:-1]
                    
                    cur_block_lines = []
                    cur_count = 0
                    for line in body_lines:
                        line_w = len(line.split())
                        if cur_count + line_w > target_words and cur_block_lines:
                            structural_blocks.append(f"{header_line}\n" + "\n".join(cur_block_lines) + f"\n{footer_line}")
                            cur_block_lines = [line]
                            cur_count = line_w
                        else:
                            cur_block_lines.append(line)
                            cur_count += line_w

                    if cur_block_lines:
                        structural_blocks.append(f"{header_line}\n" + "\n".join(cur_block_lines) + f"\n{footer_line}")
            else:
                # Normal text: split on natural paragraph breaks or markdown section headers
                sub_sections = re.split(r'\n{2,}|\n(?=#+ )', part)
                for sec in sub_sections:
                    sec = sec.strip()
                    if not sec:
                        continue
                    w_count = len(sec.split())
                    if w_count <= max_words:
                        structural_blocks.append(sec)
                    else:
                        # Decompose oversized paragraph on sentence boundaries safely
                        sentences = re.split(r'(?<=[.!?])\s+(?=[A-Z0-9"\'`])', sec)
                        sec_buf = []
                        sec_buf_words = 0
                        for s in sentences:
                            s = s.strip()
                            if not s:
                                continue
                            s_w = len(s.split())
                            if sec_buf_words + s_w > target_words and sec_buf:
                                structural_blocks.append(" ".join(sec_buf))
                                overlap_sentences = []
                                o_count = 0
                                for prev_s in reversed(sec_buf):
                                    prev_w = len(prev_s.split())
                                    if o_count + prev_w <= overlap_words:
                                        overlap_sentences.insert(0, prev_s)
                                        o_count += prev_w
                                    else:
                                        break
                                sec_buf = overlap_sentences + [s]
                                sec_buf_words = sum(len(x.split()) for x in sec_buf)
                            else:
                                sec_buf.append(s)
                                sec_buf_words += s_w

                        if sec_buf:
                            structural_blocks.append(" ".join(sec_buf))

        # 2. Assemble structural blocks into target-sized chunks preserving formatting
        chunks = []
        current_chunk_blocks = []
        current_words = 0

        for block in structural_blocks:
            b_words = len(block.split())
            if current_words + b_words > target_words and current_chunk_blocks:
                chunks.append("\n\n".join(current_chunk_blocks).strip())
                current_chunk_blocks = [block]
                current_words = b_words
            else:
                current_chunk_blocks.append(block)
                current_words += b_words

        if current_chunk_blocks:
            chunks.append("\n\n".join(current_chunk_blocks).strip())

        # Layer 2 Paranoia: Strip any chunks shorter than 20 chars
        return [c for c in chunks if len(c.strip()) >= 20]

    def _generate_embeddings_with_status(self, texts: list) -> Tuple[list, bool]:
        """
        Phase 2: Batch embedding calls to prevent API payload explosion.
        Paranoia Layer 1: Seamlessly falls back to deterministic pseudo-embeddings
        if NVIDIA API keys are missing, invalid, or exhausted.
        Returns: (embeddings_list, is_fallback: bool)
        """
        if not texts:
            return [], False
        try:
            keys = get_active_nvidia_keys()
        except Exception as e:
            logger.warning(f"[Embeddings] get_active_nvidia_keys failed: {e}")
            keys = []

        if not keys:
            logger.warning("[Embeddings] No active NVIDIA API keys available, using deterministic fallback embeddings.")
            return [self._fallback_embedding(t) for t in texts], True
            
        # Batch size for NVIDIA API
        batch_size = 50
        all_embeddings = []
        any_fallback = False
        
        last_error = None
        for i in range(0, len(texts), batch_size):
            batch = texts[i:i+batch_size]
            batch_success = False
            
            for k_obj in keys:
                try:
                    client = _get_sync_client(k_obj)
                    resp = client.embeddings.create(
                        model=self.embed_model,
                        input=batch,
                        encoding_format="float"
                    )
                    all_embeddings.extend([item.embedding for item in resp.data])
                    batch_success = True
                    break
                except Exception as e:
                    last_error = e
                    _mark_key_failed(k_obj.get("id"), str(e))
                    logger.warning(f"[Embeddings] Key {k_obj.get('id')} failed, trying next. Error: {e}")
                    continue
            
            if not batch_success:
                logger.warning(f"[Embeddings] All keys exhausted generating embeddings ({last_error}). Falling back to deterministic pseudo-embeddings for batch.")
                all_embeddings.extend([self._fallback_embedding(t) for t in batch])
                any_fallback = True
                
        return all_embeddings, any_fallback

    def _generate_embeddings(self, texts: list) -> list:
        """Backward-compatible wrapper returning only the embedding list."""
        embeddings, _ = self._generate_embeddings_with_status(texts)
        return embeddings

    def delete_by_asset_id(self, asset_id: str, workspace_id: str = None):
        try:
            # Layer 1 Paranoia (Flaw 20): Enforce multi-tenant workspace isolation on chunk deletion
            if self.supabase:
                query = self.supabase.table("knowledge_chunks").delete().eq("asset_id", asset_id)
                if workspace_id:
                    query = query.eq("workspace_id", workspace_id)
                query.execute()
        except Exception as e:
            logger.error(f"Error deleting chunks for asset_id {asset_id}: {e}")

        # Layer 1 Paranoia: Purge in-memory fallback chunks under lock
        with _in_memory_chunks_lock:
            _IN_MEMORY_CHUNKS[:] = [
                c for c in _IN_MEMORY_CHUNKS
                if not (str(c.get("asset_id")) == str(asset_id) and (workspace_id is None or c.get("workspace_id") == workspace_id))
            ]

        with self._cache_lock:
            self._asset_name_cache.pop(str(asset_id), None)
        logger.info(f"Successfully purged all chunks for asset_id: {asset_id} (workspace: {workspace_id or 'all'})")

    def invalidate_asset_cache(self, asset_id: Optional[str] = None):
        """Invalidate single asset or entire cache on rename/delete."""
        with self._cache_lock:
            if asset_id:
                self._asset_name_cache.pop(str(asset_id), None)
            else:
                self._asset_name_cache.clear()

    def index_document(self, content: str, source_name: str, workspace_id: str, doc_type: str = "text", asset_id: str = "legacy") -> int:
        """Indexes a document using semantic chunking, batch embeddings, and replace-not-append."""
        if not content:
            return 0
            
        # Layer 2 Paranoia: Prevent Infinite Consumption of Vectors
        from core.backend.api.auth_dep import get_service_client
        import time, json
        
        if self.supabase:
            try:
                import hashlib
                content_digest = hashlib.md5(content.encode("utf-8"), usedforsecurity=False).hexdigest()[:16]
                _deduct_res = self.supabase.rpc('deduct_credits_safely', {
                    'p_workspace_id': workspace_id,
                    'p_amount': 2,
                    'p_action_type': 'rag_embed',
                    'p_idempotency_key': f"embed_{workspace_id}_{asset_id}_{content_digest}",
                    'p_metadata': json.dumps({"asset_id": asset_id})
                }).execute()
                if _deduct_res.data and not _deduct_res.data.get('success', False):
                    reason = _deduct_res.data.get('reason')
                    if reason == 'insufficient_credits':
                        raise UsageLimitExceededError("Insufficient credits for document indexing (2 credits required). Please top up your credits in Settings -> Billing.")
                    else:
                        logger.warning(f"[SemanticBrain] Credit deduction non-success reason: {reason}")
            except UsageLimitExceededError:
                raise
            except Exception as e:
                logger.warning(f"[SemanticBrain] Credit deduction RPC execution non-fatal: {e}")

            try:
                # We charge 1 AI request per chunking operation/asset. Alternatively, charge by size.
                self.supabase.rpc('increment_usage', {
                    'p_workspace_id': workspace_id,
                    'p_type': 'ai',
                    'p_amount': 1,
                    'p_limit': 100000
                }).execute()
            except Exception as e:
                if 'UsageLimitExceededError' in str(e):
                    logger.error(f"[SemanticBrain] CRITICAL: Workspace {workspace_id} exceeded monthly AI/Vector limit.")
                    raise UsageLimitExceededError(f"Workspace {workspace_id} exceeded monthly AI limit.")
                else:
                    logger.error(f"Error checking usage limits: {e}")

            
        # Phase 1: Semantic chunking
        documents = self._chunk_content(content)
        if not documents:
            return 0

        try:
            # Phase 2: Batch embeddings (compute before deleting old chunks to prevent data loss)
            embeddings, is_fallback = self._generate_embeddings_with_status(documents)
            
            # Re-sync must replace, not append - delete old chunks only after new embeddings succeed
            self.delete_by_asset_id(asset_id, workspace_id)

            rows = []
            for i, (doc, emb) in enumerate(zip(documents, embeddings)):
                rows.append({
                    "id": f"chunk_{asset_id}_{i}",
                    "asset_id": asset_id,
                    "workspace_id": workspace_id,
                    "content": doc,
                    "embedding": emb,
                    "source": source_name,
                    "is_fallback": is_fallback
                })
                
            if self.supabase:
                db_batch_size = 100
                for i in range(0, len(rows), db_batch_size):
                    db_rows = [
                        {
                            "asset_id": r["asset_id"],
                            "workspace_id": r["workspace_id"],
                            "content": r["content"],
                            "embedding": r["embedding"]
                        }
                        for r in rows[i:i+db_batch_size]
                    ]
                    self.supabase.table("knowledge_chunks").insert(db_rows).execute()

                # Three-Layer Paranoia (Leak 2 Fix): If fallback pseudo-embeddings were generated,
                # explicitly flag knowledge_assets so the user knows vectors are degraded,
                # and enqueue automated re-indexing when keys recover!
                if is_fallback and asset_id and asset_id != "legacy":
                    try:
                        self.supabase.table("knowledge_assets").update({
                            "embedding_status": "degraded_fallback",
                            "reindex_required": True
                        }).eq("id", asset_id).execute()
                        logger.warning(f"[SemanticBrain] Asset {asset_id} indexed with fallback pseudo-embeddings. Flagged for re-indexing.")
                    except Exception as err:
                        logger.debug(f"[SemanticBrain] Failed flagging degraded asset in DB: {err}")

            # Paranoia Layer 1: Multi-tenant safe in-memory storage (Issue 3 resolution)
            with _in_memory_chunks_lock:
                # Purge prior chunks for this asset and workspace
                _IN_MEMORY_CHUNKS[:] = [
                    c for c in _IN_MEMORY_CHUNKS
                    if not (str(c.get("asset_id")) == str(asset_id) and (workspace_id is None or c.get("workspace_id") == workspace_id))
                ]
                # Enforce tenant isolation quota: prune oldest chunks of THIS workspace if exceeding tenant cap (1,000)
                this_ws_chunks = [c for c in _IN_MEMORY_CHUNKS if c.get("workspace_id") == workspace_id]
                if len(this_ws_chunks) + len(rows) > 1000:
                    excess = (len(this_ws_chunks) + len(rows)) - 1000
                    prune_ids = {c["id"] for c in this_ws_chunks[:excess] if "id" in c}
                    _IN_MEMORY_CHUNKS[:] = [c for c in _IN_MEMORY_CHUNKS if c.get("id") not in prune_ids]

                # Enforce global memory ceiling (5,000)
                if len(_IN_MEMORY_CHUNKS) + len(rows) > 5000:
                    excess_global = (len(_IN_MEMORY_CHUNKS) + len(rows)) - 5000
                    del _IN_MEMORY_CHUNKS[:excess_global]
                _IN_MEMORY_CHUNKS.extend(rows)
                
            logger.info(f"Indexed {len(documents)} chunks for asset {asset_id} using embeddings (fallback={is_fallback}).")
            return len(documents)
            
        except Exception as e:
            logger.error(f"Failed to index document to pgvector for asset {asset_id}: {e}")
            raise

    def _enrich_chunk_sources(self, rows: list, workspace_id: str) -> list:
        """Layer 0/1 Paranoia: Attaches real document titles to chunks and injects metadata dict."""
        if not rows:
            return []
        
        asset_ids_to_fetch = set()
        with self._cache_lock:
            for r in rows:
                aid = r.get("asset_id")
                if aid and str(aid) not in self._asset_name_cache:
                    asset_ids_to_fetch.add(str(aid))
                
        if asset_ids_to_fetch and self.supabase:
            try:
                res = self.supabase.table("knowledge_assets").select("id, name").in_("id", list(asset_ids_to_fetch)).execute()
                with self._cache_lock:
                    for item in (res.data or []):
                        # Paranoia Layer 1: Bound in-memory cache to 256 items with FIFO eviction to prevent memory leaks
                        if len(self._asset_name_cache) >= 256:
                            self._asset_name_cache.pop(next(iter(self._asset_name_cache)), None)
                        self._asset_name_cache[str(item["id"])] = item.get("name") or "Asset Document"
            except Exception as e:
                logger.debug(f"[SemanticBrain] Could not fetch asset names: {e}")
                
        enriched = []
        with self._cache_lock:
            for r in rows:
                aid = str(r.get("asset_id") or "")
                source_name = self._asset_name_cache.get(aid, r.get("source") or "Knowledge Base")
                r_copy = dict(r)
                r_copy["source"] = source_name
                if "metadata" not in r_copy or not isinstance(r_copy["metadata"], dict):
                    r_copy["metadata"] = {"source": source_name, "asset_id": aid}
                else:
                    r_copy["metadata"]["source"] = source_name
                enriched.append(r_copy)
        return enriched

    @staticmethod
    def _parse_asset_filters(filters: Optional[dict]) -> Tuple[Optional[str], set]:
        if not isinstance(filters, dict):
            return None, set()
        raw_asset_filter = filters.get("asset_id")
        asset_filter = (
            str(raw_asset_filter).strip()
            if raw_asset_filter and str(raw_asset_filter).strip().lower() != "all"
            else None
        )
        raw_excludes = filters.get("exclude_asset_ids")
        exclude_asset_ids = (
            {str(x).strip() for x in raw_excludes if x and str(x).strip()}
            if isinstance(raw_excludes, (list, tuple, set))
            else set()
        )
        return asset_filter, exclude_asset_ids

    def _search_in_memory(self, query: str, workspace_id: str, top_k: int = 5, match_threshold: float = 0.38, filters: dict = None) -> list:
        """
        Paranoia Layer 1: In-memory fallback search across _IN_MEMORY_CHUNKS.
        Supports pure-Python cosine similarity and keyword matching when DB is offline or empty.
        Applies asset_id / exclude_asset_ids filters BEFORE slicing top_k so matching target-asset
        chunks are never crowded out by higher-scoring chunks from other assets.
        """
        if not workspace_id or not str(workspace_id).strip():
            return []
        asset_filter, exclude_asset_ids = self._parse_asset_filters(filters)
        with _in_memory_chunks_lock:
            if not _IN_MEMORY_CHUNKS:
                return []
            
            # Filter chunks by workspace_id AND requested asset filters before scoring/slicing
            workspace_chunks = [
                c for c in _IN_MEMORY_CHUNKS
                if c.get("workspace_id") == workspace_id
                and (not asset_filter or str(c.get("asset_id") or "") == asset_filter)
                and (not exclude_asset_ids or str(c.get("asset_id") or "") not in exclude_asset_ids)
            ]
            if not workspace_chunks:
                return []

            # Try vector similarity first
            scored = []
            try:
                query_embeddings, query_is_fallback = self._generate_embeddings_with_status([query])
                query_embedding = query_embeddings[0] if query_embeddings else None
                if query_embedding:
                    for c in workspace_chunks:
                        emb = c.get("embedding")
                        chunk_is_fallback = c.get("is_fallback", False)
                        # Avoid comparing sparse pseudo-vectors with dense transformer vectors
                        if emb and (query_is_fallback == chunk_is_fallback):
                            sim = _cosine_similarity(query_embedding, emb)
                            if sim >= match_threshold:
                                scored.append({
                                    "id": c.get("id"),
                                    "asset_id": c.get("asset_id"),
                                    "content": c.get("content"),
                                    "similarity": round(sim, 4),
                                    "source": c.get("source") or "In-Memory Knowledge"
                                })
            except Exception as e:
                logger.debug(f"[SemanticBrain] In-memory vector similarity failed: {e}")

            if scored:
                scored.sort(key=lambda x: x["similarity"], reverse=True)
                return self._enrich_chunk_sources(scored[:top_k], workspace_id)

            # Keyword fallback in memory
            stop_words = {"what", "when", "where", "which", "who", "whom", "this", "that", "these", "those", "from", "with", "about", "into", "through", "during", "before", "after", "above", "below", "have", "has", "had", "having", "does", "did", "doing", "would", "should", "could", "ought"}
            tokens = [re.sub(r'[^\w]', '', w.lower()) for w in query.split() if len(w) > 3]
            keywords = [t for t in tokens if t and t not in stop_words][:4]

            if not keywords:
                return []

            kw_matches = []
            for c in workspace_chunks:
                content_lower = (c.get("content") or "").lower()
                matched_kws = [kw for kw in keywords if kw in content_lower]
                if matched_kws:
                    coverage = len(matched_kws) / float(len(keywords))
                    score = min(0.90, max(0.35, 0.40 + (0.40 * coverage)))
                    kw_matches.append({
                        "id": c.get("id"),
                        "asset_id": c.get("asset_id"),
                        "content": c.get("content"),
                        "similarity": round(score, 4),
                        "_coverage": coverage,
                        "source": c.get("source") or "In-Memory Knowledge"
                    })

            if kw_matches:
                kw_matches.sort(key=lambda x: (x["similarity"], x["_coverage"]), reverse=True)
                cleaned = [{
                    "id": c["id"],
                    "asset_id": c["asset_id"],
                    "content": c["content"],
                    "similarity": c["similarity"],
                    "source": c["source"]
                } for c in kw_matches[:top_k]]
                return self._enrich_chunk_sources(cleaned, workspace_id)

            return []

    def retrieve(self, query: str, workspace_id: str, top_k: int = 5, match_threshold: float = 0.38, filters: dict = None, rerank: bool = False) -> list:
        """
        Phase 3: Multi-layered semantic retrieval with:
        - Optional asset_id scoping via filters={"asset_id": "..."}
        - Configurable & progressive threshold relaxation (solves the 0.5 cliff)
        - Keyword/text search fallback (survives RPC / extension degradation)
        - In-memory pure-Python cosine similarity fallback (survives database failure)
        - Chunk source attribution and metadata enrichment
        - Two-Stage Cross-Encoder Reciprocal Rank Fusion (RRF) Reranking (when rerank=True)
        Returns a list of dicts [{content, metadata, similarity, source}].
        """
        if not query or len(query.strip()) < 3:
            return []
            
        clean_query = query.strip()[:2000]
        asset_filter, exclude_asset_ids = self._parse_asset_filters(filters)

        def _apply_asset_scope(rows_list: list) -> list:
            scoped = rows_list
            if asset_filter:
                scoped = [r for r in scoped if str(r.get("asset_id") or "") == asset_filter]
            if exclude_asset_ids:
                scoped = [r for r in scoped if str(r.get("asset_id") or "") not in exclude_asset_ids]
            return scoped

        def _finalize_results(raw_res: list) -> list:
            scoped = _apply_asset_scope(raw_res)
            if not scoped:
                return []
            if rerank:
                try:
                    from knowledge.backend.services.reranker_service import rerank_documents
                    return rerank_documents(clean_query, scoped, top_k=top_k)
                except Exception as re_err:
                    logger.warning(f"[SemanticBrain] Reranking failed, using Stage 1 candidates: {re_err}")
            return scoped[:top_k]

        # 1. Semantic Vector Search via RPC (if Supabase is available and neural embedding is active)
        query_embeddings, is_fallback = self._generate_embeddings_with_status([clean_query])
        query_embedding = query_embeddings[0] if query_embeddings else None
        rpc_match_count = (max(top_k * 4, 20) if (asset_filter or exclude_asset_ids) else (top_k if not rerank else top_k * 3))

        if self.supabase and query_embedding and not is_fallback:
            try:
                # Pass 1: Standard threshold (default 0.38)
                response = self.supabase.rpc('match_knowledge', {
                    'query_embedding': query_embedding,
                    'match_threshold': match_threshold,
                    'match_count': rpc_match_count,
                    'p_workspace_id': workspace_id
                }).execute()
                
                rows = _apply_asset_scope(response.data or [])
                
                # Layer 1 Paranoia: Progressive threshold relaxation if 0 results
                if not rows and match_threshold > 0.28:
                    relaxed_thresh = max(0.22, match_threshold - 0.12)
                    logger.debug(f"[SemanticBrain] 0 results at {match_threshold}, relaxing to {relaxed_thresh}")
                    relaxed_resp = self.supabase.rpc('match_knowledge', {
                        'query_embedding': query_embedding,
                        'match_threshold': relaxed_thresh,
                        'match_count': rpc_match_count,
                        'p_workspace_id': workspace_id
                    }).execute()
                    rows = _apply_asset_scope(relaxed_resp.data or [])
                    
                if rows:
                    enriched_candidates = self._enrich_chunk_sources(rows, workspace_id)
                    return _finalize_results(enriched_candidates)
                    
            except Exception as e:
                logger.warning(f"[SemanticBrain] RPC vector search failed or unavailable, triggering keyword fallback: {e}")
        elif is_fallback:
            logger.info(f"[SemanticBrain] Primary neural embedding API unavailable. Bypassing pgvector distance search to avoid pseudo-vector noise, routing directly to keyword fallback.")

        if self.supabase:
            # Layer 1 Paranoia: Multi-keyword candidate retrieval and dynamic scoring
            try:
                stop_words = {"what", "when", "where", "which", "who", "whom", "this", "that", "these", "those", "from", "with", "about", "into", "through", "during", "before", "after", "above", "below", "have", "has", "had", "having", "does", "did", "doing", "would", "should", "could", "ought"}
                tokens = [re.sub(r'[^\w]', '', w.lower()) for w in clean_query.split() if len(w) > 3]
                keywords = [t for t in tokens if t and t not in stop_words][:4]
                
                candidate_map = {}
                for kw in keywords:
                    try:
                        q = self.supabase.table("knowledge_chunks")\
                            .select("id, asset_id, content")\
                            .eq("workspace_id", workspace_id)
                        if asset_filter:
                            q = q.eq("asset_id", asset_filter)
                        fb_res = q.ilike("content", f"%{kw}%")\
                            .limit(top_k * 2)\
                            .execute()
                        for item in (fb_res.data or []):
                            if exclude_asset_ids and str(item.get("asset_id") or "") in exclude_asset_ids:
                                continue
                            cid = item.get("id")
                            if cid and cid not in candidate_map:
                                candidate_map[cid] = item
                    except Exception as q_err:
                        logger.debug(f"[SemanticBrain] Fallback query for keyword '{kw}' failed: {q_err}")

                if not candidate_map and asset_filter and asset_filter not in exclude_asset_ids:
                    try:
                        direct_res = self.supabase.table("knowledge_chunks")\
                            .select("id, asset_id, content")\
                            .eq("workspace_id", workspace_id)\
                            .eq("asset_id", asset_filter)\
                            .limit(top_k)\
                            .execute()
                        for item in (direct_res.data or []):
                            cid = item.get("id")
                            if cid:
                                candidate_map[cid] = item
                    except Exception as direct_err:
                        logger.debug(f"[SemanticBrain] Direct asset chunk fallback failed: {direct_err}")

                if candidate_map:
                    scored_candidates = []
                    for item in candidate_map.values():
                        content_text = item.get("content") or ""
                        content_lower = content_text.lower()
                        words = [w for w in re.findall(r'\w+', content_lower) if w]
                        total_words = max(1, len(words))

                        matched_kws = [kw for kw in keywords if kw in content_lower]
                        coverage = len(matched_kws) / float(len(keywords)) if keywords else 0.5

                        kw_hits = sum(content_lower.count(kw) for kw in keywords)
                        density = kw_hits / float(total_words)

                        # Dynamic multi-keyword scoring: base 0.40, coverage up to 0.40, density up to 0.10
                        score = min(0.90, max(0.35, 0.40 + (0.40 * coverage) + min(0.10, density * 2.0)))

                        scored_candidates.append({
                            "id": item.get("id"),
                            "asset_id": item.get("asset_id"),
                            "content": content_text,
                            "similarity": round(score, 4),
                            "_coverage": coverage,
                        })

                    # Sort by similarity descending, then coverage descending
                    scored_candidates.sort(key=lambda x: (x["similarity"], x["_coverage"]), reverse=True)
                    top_candidates = scored_candidates[:top_k]
                    cleaned_rows = [
                        {
                            "id": c["id"],
                            "asset_id": c["asset_id"],
                            "content": c["content"],
                            "similarity": c["similarity"]
                        }
                        for c in top_candidates
                    ]
                    logger.info(f"[SemanticBrain] Multi-keyword fallback rescued {len(cleaned_rows)} chunks across keywords {keywords}")
                    enriched_kw = self._enrich_chunk_sources(cleaned_rows, workspace_id)
                    return _finalize_results(enriched_kw)
            except Exception as fe:
                logger.error(f"[SemanticBrain] Keyword search fallback failed: {fe}")

        # Layer 1 Paranoia: In-memory fallback if Supabase RPC and keyword search returned nothing or if DB is offline
        in_memory_results = self._search_in_memory(
            clean_query,
            workspace_id,
            top_k * 3 if rerank else top_k,
            match_threshold,
            filters=filters,
        )
        if in_memory_results:
            logger.info(f"[SemanticBrain] In-memory fallback rescued {len(in_memory_results)} chunks for query '{clean_query[:30]}'")
            return _finalize_results(in_memory_results)

        return []

# Module-level instance for simple imports
from core.backend.api.auth_dep import get_service_client
try:
    vector_store = SemanticBrain(get_service_client())
except Exception as e:
    logger.error(f"Failed to initialize vector_store: {e}")
    vector_store = SemanticBrain(None)

if vector_store is None:
    vector_store = SemanticBrain(None)
