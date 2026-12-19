import logging
from typing import List, Dict, Optional, Any
from supabase import Client

logger = logging.getLogger(__name__)

class PersonaService:
    # ──────────────────────────────────────────────────────────────────────────
    # Internal Helpers (Normalization & Paranoia Guards)
    # ──────────────────────────────────────────────────────────────────────────

    @staticmethod
    def _normalize_string_list(val: Any) -> List[str]:
        """Layer 2 Paranoia: Safely normalizes and caps list or string inputs into a clean list of strings."""
        MAX_ITEMS = 50
        MAX_ITEM_LEN = 500
        if not val:
            return []
        if isinstance(val, str):
            # Split comma or newline delimited strings
            items = [item.strip()[:MAX_ITEM_LEN] for line in val.split("\n") for item in line.split(",") if item.strip()]
            seen = []
            for item in items:
                if item not in seen:
                    seen.append(item)
                if len(seen) >= MAX_ITEMS:
                    break
            return seen
        if isinstance(val, (list, tuple)):
            clean = []
            for item in val:
                if item and isinstance(item, str):
                    s = item.strip()[:MAX_ITEM_LEN]
                    if s and s not in clean:
                        clean.append(s)
                elif item:
                    s = str(item).strip()[:MAX_ITEM_LEN]
                    if s and s not in clean:
                        clean.append(s)
                if len(clean) >= MAX_ITEMS:
                    break
            return clean
        return []

    @staticmethod
    def _format_persona_output(row: Dict[str, Any]) -> Dict[str, Any]:
        """Provides dual snake_case and camelCase output so all frontends work without translation errors."""
        res = dict(row)
        res["painPoints"] = res.get("pain_points") or []
        res["targetTitles"] = res.get("target_titles") or []
        res["valueProp"] = res.get("value_prop") or ""
        res["toneTweaks"] = res.get("tone_tweaks") or ""
        return res

    @staticmethod
    def _invalidate_brain_cache(workspace_id: str):
        try:
            from campaigns.backend.services.elein_executor import invalidate_brain_cache
            invalidate_brain_cache(workspace_id)
        except Exception:
            pass

    # ──────────────────────────────────────────────────────────────────────────
    # Personas
    # ──────────────────────────────────────────────────────────────────────────

    @staticmethod
    def get_personas(supabase: Client, workspace_id: str) -> List[Dict]:
        try:
            res = supabase.table("personas").select("*").eq("workspace_id", workspace_id).order("created_at", desc=False).execute()
            rows = res.data or []
            return [PersonaService._format_persona_output(r) for r in rows]
        except Exception as e:
            logger.error(f"[PersonaService] Error fetching personas: {e}")
            return []

    @staticmethod
    def _pick_alias_value(data: dict, camel_key: str, snake_key: str) -> Any:
        """Pick non-None value between camelCase and snake_case keys so unset/null aliases don't clobber provided values."""
        if data.get(camel_key) is not None:
            return data.get(camel_key)
        return data.get(snake_key)

    @staticmethod
    def _clean_text(val: Any, max_len: int = 5000) -> str:
        if val is None:
            return ""
        return str(val).strip()[:max_len]

    @staticmethod
    def create_persona(supabase: Client, workspace_id: str, data: dict) -> dict:
        title = PersonaService._clean_text(data.get("title"), 255) or "New Persona"
        pain_points = PersonaService._normalize_string_list(
            PersonaService._pick_alias_value(data, "painPoints", "pain_points")
        )
        value_prop = PersonaService._clean_text(
            PersonaService._pick_alias_value(data, "valueProp", "value_prop"), 5000
        )
        target_titles = PersonaService._normalize_string_list(
            PersonaService._pick_alias_value(data, "targetTitles", "target_titles")
        )
        tone_tweaks = PersonaService._clean_text(
            PersonaService._pick_alias_value(data, "toneTweaks", "tone_tweaks"), 5000
        )

        full_payload = {
            "workspace_id": workspace_id,
            "title": title,
            "pain_points": pain_points,
            "value_prop": value_prop,
            "target_titles": target_titles,
            "tone_tweaks": tone_tweaks
        }

        # Layer 1 Paranoia: Handle un-migrated databases gracefully if new columns are missing
        try:
            res = supabase.table("personas").insert(full_payload).execute()
        except Exception as e:
            err_msg = str(e).lower()
            if "column" in err_msg and ("does not exist" in err_msg or "pgrst204" in err_msg or "42703" in err_msg):
                logger.warning(f"[PersonaService] Missing extended persona columns in DB, falling back to base columns: {e}")
                base_payload = {
                    "workspace_id": workspace_id,
                    "title": title,
                    "pain_points": pain_points
                }
                res = supabase.table("personas").insert(base_payload).execute()
            else:
                raise

        if not res.data:
            raise Exception("Failed to create persona")

        created = res.data[0]
        PersonaService._invalidate_brain_cache(workspace_id)
        return PersonaService._format_persona_output(created)

    @staticmethod
    def _fetch_persona_safe(supabase: Client, workspace_id: str, persona_id: str) -> Optional[dict]:
        try:
            existing = supabase.table("personas").select("*").eq("id", persona_id).eq("workspace_id", workspace_id).maybe_single().execute()
            return PersonaService._format_persona_output(existing.data) if existing and existing.data else None
        except Exception as e:
            err_msg = str(e).lower()
            if "22p02" in err_msg or "invalid input syntax for type uuid" in err_msg:
                return None
            raise

    @staticmethod
    def update_persona(supabase: Client, workspace_id: str, persona_id: str, data: dict) -> Optional[dict]:
        updates = {}
        if "title" in data:
            updates["title"] = PersonaService._clean_text(data.get("title"), 255) or "Untitled Persona"
        if "painPoints" in data or "pain_points" in data:
            updates["pain_points"] = PersonaService._normalize_string_list(
                PersonaService._pick_alias_value(data, "painPoints", "pain_points")
            )
        if "valueProp" in data or "value_prop" in data:
            updates["value_prop"] = PersonaService._clean_text(
                PersonaService._pick_alias_value(data, "valueProp", "value_prop"), 5000
            )
        if "targetTitles" in data or "target_titles" in data:
            updates["target_titles"] = PersonaService._normalize_string_list(
                PersonaService._pick_alias_value(data, "targetTitles", "target_titles")
            )
        if "toneTweaks" in data or "tone_tweaks" in data:
            updates["tone_tweaks"] = PersonaService._clean_text(
                PersonaService._pick_alias_value(data, "toneTweaks", "tone_tweaks"), 5000
            )

        if not updates:
            # If no updates were supplied, return existing record (or None on bad UUID)
            return PersonaService._fetch_persona_safe(supabase, workspace_id, persona_id)

        # Layer 1 Paranoia: Handle un-migrated DB gracefully and invalid UUID (22P02) cleanly
        try:
            res = supabase.table("personas").update(updates).eq("id", persona_id).eq("workspace_id", workspace_id).execute()
        except Exception as e:
            err_msg = str(e).lower()
            if "22p02" in err_msg or "invalid input syntax for type uuid" in err_msg:
                return None
            if "column" in err_msg and ("does not exist" in err_msg or "pgrst204" in err_msg or "42703" in err_msg):
                logger.warning(f"[PersonaService] Missing extended persona columns on update, stripping them: {e}")
                fallback_updates = {k: v for k, v in updates.items() if k in ["title", "pain_points"]}
                if fallback_updates:
                    res = supabase.table("personas").update(fallback_updates).eq("id", persona_id).eq("workspace_id", workspace_id).execute()
                else:
                    return PersonaService._fetch_persona_safe(supabase, workspace_id, persona_id)
            else:
                raise

        if not res.data:
            return None
        updated = res.data[0]
        PersonaService._invalidate_brain_cache(workspace_id)
        return PersonaService._format_persona_output(updated)

    @staticmethod
    def delete_persona(supabase: Client, workspace_id: str, persona_id: str) -> bool:
        try:
            res = supabase.table("personas").delete().eq("id", persona_id).eq("workspace_id", workspace_id).execute()
            deleted = bool(res and res.data and len(res.data) > 0)
            if deleted:
                PersonaService._invalidate_brain_cache(workspace_id)
            return deleted
        except Exception as e:
            logger.error(f"[PersonaService] Error deleting persona {persona_id}: {e}")
            return False

    # ──────────────────────────────────────────────────────────────────────────
    # Objections (Dual-Table Resiliency & Auto-Sync)
    # ──────────────────────────────────────────────────────────────────────────

    @staticmethod
    def _get_primary_objection_table(supabase: Client, workspace_id: str) -> str:
        """Determines whether knowledge_objections or objections is active in this environment."""
        try:
            # Try knowledge_objections first
            supabase.table("knowledge_objections").select("id").limit(1).execute()
            return "knowledge_objections"
        except Exception:
            return "objections"

    @staticmethod
    def get_objections(supabase: Client, workspace_id: str) -> List[Dict]:
        """
        Layer 0 & 1 Paranoia (Flaw 4): Fetches objections across both knowledge_objections and legacy objections tables.
        Merges results seamlessly, deduplicating by ID and normalized trigger to prevent data blindness
        when migrating or having historical rows in both tables.
        """
        combined = []
        seen_ids = set()
        seen_triggers = set()

        # 1. Query modern table first (canonical precedence)
        try:
            res_modern = supabase.table("knowledge_objections").select("*").eq("workspace_id", workspace_id).order("created_at", desc=False).execute()
            for row in (res_modern.data or []):
                rid = str(row.get("id") or "")
                trig = str(row.get("trigger") or row.get("name") or "").strip().lower()
                if rid:
                    seen_ids.add(rid)
                if trig:
                    seen_triggers.add(trig)
                combined.append(row)
        except Exception as e:
            logger.debug(f"[PersonaService] knowledge_objections query failed (schema/table might be pending): {e}")

        # 2. Query legacy objections table and merge non-duplicate historical rows
        try:
            res_legacy = supabase.table("objections").select("*").eq("workspace_id", workspace_id).order("created_at", desc=False).execute()
            for row in (res_legacy.data or []):
                rid = str(row.get("id") or "")
                trig = str(row.get("trigger") or row.get("name") or "").strip().lower()
                # Skip if already present from canonical knowledge_objections
                if rid and rid in seen_ids:
                    continue
                if trig and trig in seen_triggers:
                    continue
                if rid:
                    seen_ids.add(rid)
                if trig:
                    seen_triggers.add(trig)
                combined.append(row)
        except Exception as e:
            logger.debug(f"[PersonaService] legacy objections query failed (table might be absent): {e}")

        return combined

    @staticmethod
    def _find_existing_objection_by_trigger(supabase: Client, tbl: str, workspace_id: str, trigger: str) -> Optional[dict]:
        """Case-insensitive trigger lookup preserving exact-eq fast path for indexed queries and mocks."""
        try:
            existing = supabase.table(tbl).select("*").eq("workspace_id", workspace_id).eq("trigger", trigger).maybe_single().execute()
            if existing and isinstance(getattr(existing, "data", None), dict):
                return existing.data
        except Exception:
            pass

        try:
            all_rows = supabase.table(tbl).select("*").eq("workspace_id", workspace_id).execute()
            rows = getattr(all_rows, "data", None)
            if isinstance(rows, list):
                trig_low = trigger.strip().lower()
                for row in rows:
                    if isinstance(row, dict) and str(row.get("trigger") or "").strip().lower() == trig_low:
                        return row
        except Exception:
            pass
        return None

    @staticmethod
    def create_objection(supabase: Client, workspace_id: str, data: dict) -> dict:
        trigger = (data.get("trigger") or "General Objection").strip()[:500] or "General Objection"
        playbook = (data.get("playbook") or "").strip()[:5000]

        # Layer 2 Paranoia: Case-insensitive duplicate trigger check in same workspace and sync both tables
        for tbl in ["knowledge_objections", "objections"]:
            try:
                existing_data = PersonaService._find_existing_objection_by_trigger(supabase, tbl, workspace_id, trigger)
                if existing_data:
                    upd = supabase.table(tbl).update({"playbook": playbook}).eq("id", existing_data["id"]).eq("workspace_id", workspace_id).execute()
                    other_tbl = "objections" if tbl == "knowledge_objections" else "knowledge_objections"
                    try:
                        other_existing = PersonaService._find_existing_objection_by_trigger(supabase, other_tbl, workspace_id, trigger)
                        if other_existing and other_existing.get("id"):
                            supabase.table(other_tbl).update({"playbook": playbook}).eq("id", other_existing["id"]).eq("workspace_id", workspace_id).execute()
                        else:
                            supabase.table(other_tbl).update({"playbook": playbook}).eq("workspace_id", workspace_id).eq("trigger", existing_data.get("trigger") or trigger).execute()
                    except Exception:
                        pass
                    PersonaService._invalidate_brain_cache(workspace_id)
                    return upd.data[0] if getattr(upd, "data", None) else existing_data
            except Exception:
                pass

        primary_table = PersonaService._get_primary_objection_table(supabase, workspace_id)
        new_objection = {
            "workspace_id": workspace_id,
            "trigger": trigger,
            "playbook": playbook
        }

        try:
            res = supabase.table(primary_table).insert(new_objection).execute()
            created = res.data[0]
        except Exception as e:
            # Fallback to secondary table
            sec_table = "objections" if primary_table == "knowledge_objections" else "knowledge_objections"
            try:
                res = supabase.table(sec_table).insert(new_objection).execute()
                created = res.data[0]
            except Exception:
                raise e

        # Layer 1 Paranoia: Best-effort dual-write sync
        alt_table = "objections" if primary_table == "knowledge_objections" else "knowledge_objections"
        try:
            sync_payload = dict(new_objection)
            if "id" in created:
                sync_payload["id"] = created["id"]
            supabase.table(alt_table).insert(sync_payload).execute()
        except Exception:
            pass

        PersonaService._invalidate_brain_cache(workspace_id)
        return created

    @staticmethod
    def update_objection(supabase: Client, workspace_id: str, objection_id: str, data: dict) -> Optional[dict]:
        updates = {}
        if "trigger" in data:
            updates["trigger"] = (data["trigger"] or "").strip()[:500]
        if "playbook" in data:
            updates["playbook"] = (data["playbook"] or "").strip()[:5000]

        if not updates:
            return None

        # Capture existing triggers before update so legacy split-ID duplicates sharing the same trigger stay in sync
        old_triggers = set()
        for tbl in ["knowledge_objections", "objections"]:
            try:
                pre_res = supabase.table(tbl).select("id, trigger").eq("id", objection_id).eq("workspace_id", workspace_id).execute()
                pre_rows = getattr(pre_res, "data", None)
                if isinstance(pre_rows, list):
                    for r in pre_rows:
                        if isinstance(r, dict):
                            t = str(r.get("trigger") or "").strip()
                            if t:
                                old_triggers.add(t)
            except Exception:
                pass

        updated_row = None
        # Try both tables to ensure whatever table contains the ID gets updated cleanly
        for tbl in ["knowledge_objections", "objections"]:
            try:
                res = supabase.table(tbl).update(updates).eq("id", objection_id).eq("workspace_id", workspace_id).execute()
                res_rows = getattr(res, "data", None)
                if isinstance(res_rows, list) and res_rows and not updated_row:
                    updated_row = res_rows[0]
            except Exception as err:
                err_msg = str(err).lower()
                if "22p02" in err_msg or "invalid input syntax for type uuid" in err_msg:
                    continue
                if "42p01" in err_msg or "pgrst205" in err_msg or "does not exist" in err_msg:
                    continue
                logger.warning(f"[PersonaService] Failed updating {tbl} for objection {objection_id}: {err}")

        # Sync legacy dual-table rows sharing the same trigger (case-insensitive) even when IDs differ
        if updated_row:
            sync_triggers = set(old_triggers)
            updated_trig = str(updated_row.get("trigger") or updates.get("trigger") or "").strip()
            if updated_trig:
                sync_triggers.add(updated_trig)
            sync_triggers_low = {t.lower() for t in sync_triggers if t}
            if sync_triggers_low:
                for tbl in ["knowledge_objections", "objections"]:
                    try:
                        ws_rows = supabase.table(tbl).select("id, trigger").eq("workspace_id", workspace_id).execute()
                        rows = getattr(ws_rows, "data", None)
                        if isinstance(rows, list):
                            for r in rows:
                                if not isinstance(r, dict):
                                    continue
                                rid = r.get("id")
                                rtrig = str(r.get("trigger") or "").strip().lower()
                                if rid and str(rid) != str(objection_id) and rtrig in sync_triggers_low:
                                    supabase.table(tbl).update(updates).eq("id", rid).eq("workspace_id", workspace_id).execute()
                    except Exception:
                        pass

        if updated_row:
            PersonaService._invalidate_brain_cache(workspace_id)
        return updated_row

    @staticmethod
    def delete_objection(supabase: Client, workspace_id: str, objection_id: str) -> bool:
        deleted = False
        deleted_triggers = []
        for tbl in ["knowledge_objections", "objections"]:
            try:
                res = supabase.table(tbl).delete().eq("id", objection_id).eq("workspace_id", workspace_id).execute()
                if res.data and len(res.data) > 0:
                    deleted = True
                    for r in res.data:
                        trig = str(r.get("trigger") or "").strip()
                        if trig:
                            deleted_triggers.append(trig)
            except Exception as err:
                err_msg = str(err).lower()
                if "22p02" in err_msg or "invalid input syntax for type uuid" in err_msg:
                    continue
                if "42p01" in err_msg or "pgrst205" in err_msg or "does not exist" in err_msg:
                    continue
                logger.warning(f"[PersonaService] Failed deleting from {tbl} for objection {objection_id}: {err}")

        # Clean up any legacy split-ID duplicate rows sharing the same trigger so deleted rows don't reappear
        for trig in deleted_triggers:
            for tbl in ["knowledge_objections", "objections"]:
                try:
                    supabase.table(tbl).delete().eq("workspace_id", workspace_id).eq("trigger", trig).execute()
                except Exception:
                    pass

        if deleted:
            PersonaService._invalidate_brain_cache(workspace_id)
        return deleted
