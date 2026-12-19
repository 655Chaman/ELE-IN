-- ==============================================================================
-- MIGRATION: 131_knowledge_synthesis_banned_phrases_and_objections
-- ==============================================================================
-- THREE-LAYER LOGIC ARCHITECTURE (PARANOIA FRAMEWORK):
-- Layer 0: Schema persistence - Add banned_phrases and objection_playbook columns
--          to public.knowledge_synthesis and public.knowledge_synthesis_drafts
-- Layer 1: Environmental Defense - IF NOT EXISTS guards for idempotent replay
-- Layer 2: Human Error / Data Integrity - DEFAULT '' to avoid NULL pointer issues
-- ==============================================================================

BEGIN;

-- 1. Extend active knowledge_synthesis table
ALTER TABLE public.knowledge_synthesis 
ADD COLUMN IF NOT EXISTS banned_phrases TEXT DEFAULT '',
ADD COLUMN IF NOT EXISTS objection_playbook TEXT DEFAULT '';

-- 2. Extend knowledge_synthesis_drafts table
ALTER TABLE public.knowledge_synthesis_drafts 
ADD COLUMN IF NOT EXISTS banned_phrases TEXT DEFAULT '',
ADD COLUMN IF NOT EXISTS objection_playbook TEXT DEFAULT '';

COMMIT;
