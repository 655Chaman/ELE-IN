export interface Objection {
  id: string;
  name: string;
  trigger?: string;
  keywords?: string;
  rebuttal: string;
  playbook?: string;
  created_at?: string;
}

export interface Persona {
  id: string;
  title: string;
  name?: string;
  target_titles?: string[];
  targetTitles?: string[];
  pain_points: string[] | string;
  painPoints?: string[];
  value_prop: string;
  valueProp?: string;
  tone_tweaks: string;
  toneTweaks?: string;
  created_at?: string;
}

export interface KnowledgeAsset {
  id: string;
  name: string;
  type: "pdf" | "text" | "url" | "code_intelligence" | string;
  status: string;
  error_msg?: string;
  error_message?: string;
  source_url?: string;
  chunk_count?: number;
  created_at?: string;
}
