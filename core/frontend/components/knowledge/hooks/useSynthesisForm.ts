// useSynthesisForm: Manages only synthesis form edit state.
// Do NOT add persona or asset state here.
import { useState, useEffect } from "react";
import { toast } from "sonner";
import { mutate } from "swr";
import { fetchWithAuth } from "@/lib/apiClient";

export function useSynthesisForm(
  synthesis: any, 
  mutateSynthesis: () => void,
  onDirtyChange?: (isDirty: boolean) => void
) {
  const [isEditingSynthesis, setIsEditingSynthesis] = useState(false);
  const [editedValueProp, setEditedValueProp] = useState("");
  const [editedTone, setEditedTone] = useState("");
  const [editedTargetCustomer, setEditedTargetCustomer] = useState("");
  const [editedDifferentiators, setEditedDifferentiators] = useState("");
  const [editedProofPoints, setEditedProofPoints] = useState("");
  const [editedPainPoints, setEditedPainPoints] = useState("");
  const [editedBannedPhrases, setEditedBannedPhrases] = useState("");
  const [editedObjectionPlaybook, setEditedObjectionPlaybook] = useState("");
  const [isSaving, setIsSaving] = useState(false);

  const initialValueProp = synthesis?.core_value_prop || "";
  const initialTone = Array.isArray(synthesis?.identified_tone) ? synthesis.identified_tone.join(", ") : (synthesis?.identified_tone || "");
  const initialTargetCustomer = synthesis?.target_customer_profile || "";
  const initialDifferentiators = Array.isArray(synthesis?.key_differentiators) ? synthesis.key_differentiators.join("\n") : (synthesis?.key_differentiators || "");
  const initialProofPoints = Array.isArray(synthesis?.proof_points) ? synthesis.proof_points.join("\n") : (synthesis?.proof_points || "");
  const initialPainPoints = Array.isArray(synthesis?.primary_pain_points_solved) ? synthesis.primary_pain_points_solved.join("\n") : (synthesis?.primary_pain_points_solved || "");
  const initialBannedPhrases = Array.isArray(synthesis?.banned_phrases) ? synthesis.banned_phrases.join("\n") : (synthesis?.banned_phrases || "");
  const initialObjectionPlaybook = synthesis?.objection_playbook || "";

  const isDirty = isEditingSynthesis && (
    editedValueProp !== initialValueProp ||
    editedTone !== initialTone ||
    editedTargetCustomer !== initialTargetCustomer ||
    editedDifferentiators !== initialDifferentiators ||
    editedProofPoints !== initialProofPoints ||
    editedPainPoints !== initialPainPoints ||
    editedBannedPhrases !== initialBannedPhrases ||
    editedObjectionPlaybook !== initialObjectionPlaybook
  );

  useEffect(() => {
    onDirtyChange?.(Boolean(isDirty));
  }, [isDirty, onDirtyChange]);

  // Environmental Failure & Paranoia Protection: Block accidental tab/window close when editing
  useEffect(() => {
    if (!isDirty) return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [isDirty]);

  useEffect(() => {
    return () => {
      onDirtyChange?.(false);
    };
  }, [onDirtyChange]);

  const resetFields = () => {
    setEditedValueProp(synthesis?.core_value_prop || "");
    setEditedTone(Array.isArray(synthesis?.identified_tone) ? synthesis.identified_tone.join(", ") : (synthesis?.identified_tone || ""));
    setEditedTargetCustomer(synthesis?.target_customer_profile || "");
    setEditedDifferentiators(Array.isArray(synthesis?.key_differentiators) ? synthesis.key_differentiators.join("\n") : (synthesis?.key_differentiators || ""));
    setEditedProofPoints(Array.isArray(synthesis?.proof_points) ? synthesis.proof_points.join("\n") : (synthesis?.proof_points || ""));
    setEditedPainPoints(Array.isArray(synthesis?.primary_pain_points_solved) ? synthesis.primary_pain_points_solved.join("\n") : (synthesis?.primary_pain_points_solved || ""));
    setEditedBannedPhrases(Array.isArray(synthesis?.banned_phrases) ? synthesis.banned_phrases.join("\n") : (synthesis?.banned_phrases || ""));
    setEditedObjectionPlaybook(synthesis?.objection_playbook || "");
  };

  useEffect(() => {
    // Layer 1 Paranoia: Prevent SWR or background polling from wiping out active user edits
    if (isDirty || isEditingSynthesis) return;
    resetFields();
  }, [synthesis, isDirty, isEditingSynthesis]);

  const handleCancel = () => {
    resetFields();
    setIsEditingSynthesis(false);
    onDirtyChange?.(false);
  };

  const handleSaveSynthesis = async () => {
    // Layer 2 Paranoia: Prevent saving empty or whitespace-only core value proposition
    const trimmedValueProp = editedValueProp.trim();
    if (!trimmedValueProp) {
      toast.error("Core value proposition cannot be empty.");
      return;
    }

    setIsSaving(true);
    try {
      const res = await fetchWithAuth("/api/assets/knowledge/synthesis", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ 
          core_value_prop: trimmedValueProp, 
          identified_tone: editedTone.split(",").map(t => t.trim()).filter(Boolean),
          target_customer_profile: editedTargetCustomer.trim(),
          key_differentiators: editedDifferentiators.split("\n").map(t => t.trim()).filter(Boolean),
          proof_points: editedProofPoints.split("\n").map(t => t.trim()).filter(Boolean),
          primary_pain_points_solved: editedPainPoints.split("\n").map(t => t.trim()).filter(Boolean),
          banned_phrases: editedBannedPhrases
            .split(/[\n,]/)
            .map(t => t.trim())
            .filter(Boolean)
            .join(", "),
          objection_playbook: editedObjectionPlaybook.trim()
        })
      });
      if (!res.ok) {
        let msg = "Failed to update synthesis";
        try {
          const data = await res.json();
          msg = data.detail || msg;
        } catch (e) {}
        throw new Error(msg);
      }
      toast.success("Company profile successfully updated.");
      setIsEditingSynthesis(false);
      onDirtyChange?.(false);
      mutateSynthesis();
      mutate("/api/knowledge/campaign-context");
      mutate("/api/assets/knowledge/synthesis");
    } catch (err: any) {
      toast.error(err.message || "Failed to save changes.");
    } finally {
      setIsSaving(false);
    }
  };

  const [isApproving, setIsApproving] = useState(false);

  const handleApproveSynthesis = async () => {
    setIsApproving(true);
    try {
      const res = await fetchWithAuth("/api/assets/knowledge/synthesis/approve", {
        method: "POST"
      });
      if (!res.ok) {
        let msg = "Failed to approve synthesis";
        try { const err = await res.json(); msg = err.detail || msg; } catch(e) {}
        throw new Error(msg);
      }
      toast.success("Company profile approved and locked in!");
      mutateSynthesis();
      mutate("/api/knowledge/campaign-context");
      mutate("/api/assets/knowledge/synthesis");
    } catch (err: any) {
      toast.error(err.message || "Failed to approve synthesis");
    } finally {
      setIsApproving(false);
    }
  };

  return {
    isEditingSynthesis, setIsEditingSynthesis,
    editedValueProp, setEditedValueProp,
    editedTone, setEditedTone,
    editedTargetCustomer, setEditedTargetCustomer,
    editedDifferentiators, setEditedDifferentiators,
    editedProofPoints, setEditedProofPoints,
    editedPainPoints, setEditedPainPoints,
    editedBannedPhrases, setEditedBannedPhrases,
    editedObjectionPlaybook, setEditedObjectionPlaybook,
    handleSaveSynthesis,
    handleCancel,
    isSaving,
    handleApproveSynthesis,
    isApproving,
    isDirty
  };
}
