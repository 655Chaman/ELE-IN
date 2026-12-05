import { fetchWithAuth, fetcher } from "@/lib/apiClient"
import useSWR from 'swr'

export interface KeyConfig {
  api_key_apify?: string;
  api_key_mailsso?: string;
  api_key_openai?: string;
  llm_provider?: 'openai' | 'nvidia' | 'openrouter' | 'anthropic' | 'gemini';
  api_key_llm?: string;
  llm_model?: string;
}

export function useKeys(enabled: boolean = true) {
  const { data: keys, mutate } = useSWR(enabled ? `/api/settings/` : null, (url: string) => fetcher(url).catch(() => ({})), {
    shouldRetryOnError: false
  })
  
  const saveKeys = async (newKeys: KeyConfig) => {
    await fetchWithAuth(`/api/settings/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(newKeys)
    })
    mutate(newKeys)
  }

  return {
    keys: (keys as KeyConfig) || { 
      api_key_apify: "", 
      api_key_mailsso: "", 
      api_key_openai: "",
      llm_provider: "openai", 
      api_key_llm: "", 
      llm_model: "" 
    },
    saveKeys
  }
}
