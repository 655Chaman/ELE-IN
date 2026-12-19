// usePersonaForm: Manages persona form, validation, dirty-tracking, and CRUD state.
import { useState, useMemo, useCallback } from "react";
import { toast } from "sonner";
import { fetchWithAuth } from "@/lib/apiClient";

const INITIAL_FORM = {
  title: "",
  target_titles: "",
  pain_points: "",
  value_prop: "",
  tone_tweaks: "",
};

export function usePersonaForm(_personas: any[], mutatePersonas: any) {
  const [isPersonaModalOpen, setIsPersonaModalOpen] = useState(false);
  const [editingPersonaId, setEditingPersonaId] = useState<string | null>(null);
  const [personaForm, setPersonaForm] = useState(INITIAL_FORM);
  const [initialFormSnapshot, setInitialFormSnapshot] = useState(INITIAL_FORM);
  const [isSaving, setIsSaving] = useState(false);
  const [deletingPersonaId, setDeletingPersonaId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const isDirty = useMemo(
    () =>
      personaForm.title !== initialFormSnapshot.title ||
      personaForm.target_titles !== initialFormSnapshot.target_titles ||
      personaForm.pain_points !== initialFormSnapshot.pain_points ||
      personaForm.value_prop !== initialFormSnapshot.value_prop ||
      personaForm.tone_tweaks !== initialFormSnapshot.tone_tweaks,
    [personaForm, initialFormSnapshot]
  );

  const openPersonaModal = useCallback((persona?: any, isDuplicate = false) => {
    setFormError(null);
    if (persona) {
      const next = {
        title: isDuplicate
          ? `${persona.title || persona.name || "Persona"} (Copy)`
          : persona.title || persona.name || "",
        target_titles: Array.isArray(persona.target_titles)
          ? persona.target_titles.join(", ")
          : persona.target_titles || "",
        pain_points: Array.isArray(persona.pain_points)
          ? persona.pain_points.join("\n")
          : persona.pain_points || "",
        value_prop: persona.value_prop || "",
        tone_tweaks: persona.tone_tweaks || "",
      };
      setEditingPersonaId(isDuplicate ? null : persona.id);
      setPersonaForm(next);
      setInitialFormSnapshot(next);
    } else {
      setEditingPersonaId(null);
      setPersonaForm(INITIAL_FORM);
      setInitialFormSnapshot(INITIAL_FORM);
    }
    setIsPersonaModalOpen(true);
  }, []);

  const handleSavePersona = useCallback(async () => {
    if (isSaving) return false;
    const cleanTitle = personaForm.title.trim();
    if (!cleanTitle) {
      setFormError("Persona name is required.");
      toast.error("Persona name is required");
      return false;
    }

    const parsedTitles = personaForm.target_titles
      .split(",")
      .map((t: string) => t.trim())
      .filter(Boolean);
    const parsedPains = personaForm.pain_points
      .split("\n")
      .map((t: string) => t.trim())
      .filter(Boolean);

    setFormError(null);
    setIsSaving(true);

    const payload = {
      title: cleanTitle,
      target_titles: parsedTitles,
      pain_points: parsedPains,
      value_prop: personaForm.value_prop.trim(),
      tone_tweaks: personaForm.tone_tweaks.trim(),
    };

    try {
      const url = editingPersonaId
        ? `/api/knowledge/personas/${editingPersonaId}`
        : "/api/knowledge/personas";
      const method = editingPersonaId ? "PUT" : "POST";

      const res = await fetchWithAuth(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      if (res.ok) {
        toast.success(
          editingPersonaId
            ? `Persona "${cleanTitle}" updated!`
            : `Persona "${cleanTitle}" created!`
        );
        setIsPersonaModalOpen(false);
        mutatePersonas();
        return true;
      }

      if (res.status === 402 || res.status === 403) {
        if (typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("elein:paywall-trigger", {
              detail: { type: "tier", reason: "Buyer persona limit reached" },
            })
          );
        }
        toast.info(
          "Plan buyer persona limit reached. Upgrade to unlock more target personas."
        );
        return false;
      }

      let errDetail = "Failed to save persona";
      try {
        const errData = await res.json();
        errDetail = errData.detail || errDetail;
      } catch {}
      setFormError(errDetail);
      toast.error(errDetail);
      return false;
    } catch (e: any) {
      const msg = e?.message || "Error saving persona";
      setFormError(msg);
      toast.error(msg);
      return false;
    } finally {
      setIsSaving(false);
    }
  }, [editingPersonaId, isSaving, mutatePersonas, personaForm]);

  const handleDeletePersona = useCallback(
    async (id: string, title?: string) => {
      if (!id || deletingPersonaId) return false;
      setDeletingPersonaId(id);
      try {
        const res = await fetchWithAuth(`/api/knowledge/personas/${id}`, {
          method: "DELETE",
        });
        if (res.ok) {
          toast.success(title ? `Persona "${title}" deleted!` : "Persona deleted!");
          mutatePersonas();
          return true;
        }
        let errDetail = "Failed to delete persona";
        try {
          const errData = await res.json();
          errDetail = errData.detail || errDetail;
        } catch {}
        toast.error(errDetail);
        return false;
      } catch {
        toast.error("Error deleting persona");
        return false;
      } finally {
        setDeletingPersonaId(null);
      }
    },
    [deletingPersonaId, mutatePersonas]
  );

  return {
    isPersonaModalOpen,
    setIsPersonaModalOpen,
    editingPersonaId,
    personaForm,
    setPersonaForm,
    isSaving,
    deletingPersonaId,
    isDirty,
    formError,
    setFormError,
    openPersonaModal,
    handleSavePersona,
    handleDeletePersona,
  };
}
