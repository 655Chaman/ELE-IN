import { useState, useEffect, useMemo } from "react";
import { motion, AnimatePresence } from "motion/react";
import {
  Users,
  Plus,
  Trash2,
  X,
  Lock,
  Search,
  Copy,
  RefreshCw,
  ArrowRight,
  AlertCircle,
} from "lucide-react";
import { usePersonaForm } from "./hooks/usePersonaForm";
import { usePaywall } from "@/contexts/PaywallContext";
import useSWR from "swr";
import { fetcher } from "@/lib/apiClient";
import { isPaidWorkspaceTier, isEnterpriseWorkspaceTier } from "@/lib/tierUtils";
import { ConfirmModal } from "@/components/ConfirmModal";
import { toast } from "sonner";

export function PersonaManager({
  personas,
  personasError,
  mutatePersonas,
  onNavigateTab,
}: {
  personas: any[];
  personasError?: any;
  mutatePersonas: any;
  mutateObjections?: any;
  onNavigateTab?: (tabId: string) => void;
}) {
  const {
    isPersonaModalOpen,
    setIsPersonaModalOpen,
    editingPersonaId,
    personaForm,
    setPersonaForm,
    isSaving,
    deletingPersonaId,
    isDirty,
    formError,
    openPersonaModal,
    handleSavePersona,
    handleDeletePersona,
  } = usePersonaForm(personas, mutatePersonas);

  const [searchQuery, setSearchQuery] = useState("");
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);
  const [personaToDelete, setPersonaToDelete] = useState<{ id: string; title: string } | null>(null);

  const { openPaywall } = usePaywall();
  const { data: billingData } = useSWR<{ tier?: string }>(
    "/api/elein/workspaces/billing",
    fetcher
  );
  const isBillingResolved = Boolean(billingData);
  const rawTier = billingData?.tier || "FREE";
  const isPro = isBillingResolved && isPaidWorkspaceTier(rawTier);
  const isEnterprise = isBillingResolved && isEnterpriseWorkspaceTier(rawTier);
  const isAgency = isBillingResolved && rawTier.trim().toUpperCase() === "AGENCY";
  const maxPersonas = isPro
    ? isEnterprise
      ? 50
      : isAgency
      ? 25
      : 10
    : 1;
  const currentList = Array.isArray(personas) ? personas : [];
  const isPersonaCapped =
    isBillingResolved && !isPro && currentList.length >= maxPersonas;

  const filteredPersonas = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return currentList;
    return currentList.filter((p: any) => {
      const title = String(p.title || p.name || "").toLowerCase();
      const titles = Array.isArray(p.target_titles)
        ? p.target_titles.join(" ").toLowerCase()
        : String(p.target_titles || "").toLowerCase();
      const pains = Array.isArray(p.pain_points)
        ? p.pain_points.join(" ").toLowerCase()
        : String(p.pain_points || "").toLowerCase();
      const vp = String(p.value_prop || "").toLowerCase();
      return (
        title.includes(q) ||
        titles.includes(q) ||
        pains.includes(q) ||
        vp.includes(q)
      );
    });
  }, [currentList, searchQuery]);

  const attemptCloseModal = () => {
    if (isSaving) return;
    if (isDirty) {
      setConfirmDiscardOpen(true);
    } else {
      setIsPersonaModalOpen(false);
    }
  };

  useEffect(() => {
    if (!isPersonaModalOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (confirmDiscardOpen) {
          setConfirmDiscardOpen(false);
        } else if (!isSaving) {
          if (isDirty) {
            setConfirmDiscardOpen(true);
          } else {
            setIsPersonaModalOpen(false);
          }
        }
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        handleSavePersona();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [isPersonaModalOpen, isDirty, isSaving, confirmDiscardOpen, handleSavePersona, setIsPersonaModalOpen]);

  const handleAddPersonaClick = () => {
    if (isPersonaCapped) {
      openPaywall({ featureName: "Multi-Persona Target Engine" });
      toast.info(
        `Free plan is limited to ${maxPersonas} buyer persona. Upgrade to Growth Pro to define up to 10 target personas.`
      );
      return;
    }
    openPersonaModal();
  };

  const confirmDelete = async () => {
    if (!personaToDelete) return;
    const target = personaToDelete;
    setPersonaToDelete(null);
    await handleDeletePersona(target.id, target.title);
  };

  return (
    <>
      <div className="space-y-6">
        {/* Congruent Section Header matching CompanyInfoLinearFlow */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold tracking-tight text-foreground">
                Buyer Personas
              </h2>
              {currentList.length > 0 && (
                <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium bg-primary/10 text-primary border border-primary/20">
                  {currentList.length} Defined
                </span>
              )}
              {isBillingResolved && !isPro && (
                <span className="text-[11px] font-medium px-2 py-0.5 rounded-md bg-muted text-muted-foreground border border-border">
                  {currentList.length}/{maxPersonas}
                </span>
              )}
            </div>
            <p className="text-xs text-muted-foreground leading-relaxed">
              Tailor outreach messaging, value prop overrides, and tone tweaks to each decision-maker&apos;s job title and pain points.
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {currentList.length >= 2 && (
              <div className="relative">
                <Search
                  size={13}
                  className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none"
                />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Filter personas..."
                  aria-label="Filter buyer personas"
                  className="h-9 w-44 sm:w-52 bg-background border border-border rounded-lg pl-8 pr-3 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                />
              </div>
            )}

            <button
              type="button"
              onClick={handleAddPersonaClick}
              className={`h-9 flex items-center gap-1.5 px-3.5 rounded-lg text-xs font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                isPersonaCapped
                  ? "border border-border bg-muted/40 text-muted-foreground hover:bg-muted/60"
                  : "bg-foreground text-background hover:bg-foreground/90 shadow-xs"
              }`}
            >
              {isPersonaCapped ? (
                <Lock size={12} className="text-amber-500" />
              ) : (
                <Plus size={14} />
              )}
              <span>{isPersonaCapped ? "Unlock More Personas" : "Add Persona"}</span>
            </button>
          </div>
        </div>

        {/* Error Banner */}
        {personasError && (
          <div className="p-4 rounded-xl border border-destructive/30 bg-destructive/10 text-left flex items-center justify-between gap-4">
            <div className="space-y-1">
              <p className="text-xs font-medium text-destructive">
                Failed to load buyer personas
              </p>
              <p className="text-xs text-muted-foreground leading-relaxed">
                Could not retrieve saved buyer personas. The backend may be temporarily unavailable.
              </p>
            </div>
            <button
              type="button"
              onClick={() => mutatePersonas()}
              className="px-3 py-1.5 rounded-lg text-xs font-medium border border-border bg-background hover:bg-muted text-foreground flex items-center gap-1.5 shrink-0 cursor-pointer transition-colors"
            >
              <RefreshCw size={12} />
              <span>Retry</span>
            </button>
          </div>
        )}

        {/* Personas Grid / Empty State */}
        {!personasError && currentList.length === 0 ? (
          <div className="bg-card border border-dashed border-border/70 rounded-xl py-16 px-4 flex flex-col items-center justify-center text-center">
            <div className="w-10 h-10 bg-muted/60 border border-border/40 rounded-lg flex items-center justify-center mb-3 text-muted-foreground">
              <Users className="w-5 h-5 text-muted-foreground" />
            </div>
            <h3 className="text-sm font-medium text-foreground mb-1">
              No Buyer Personas Defined
            </h3>
            <p className="text-xs text-muted-foreground max-w-md mb-5 leading-relaxed">
              Define your target buyer personas so outreach notes, icebreakers, and AI replies adapt automatically to each prospect&apos;s title.
            </p>
            <button
              type="button"
              onClick={handleAddPersonaClick}
              className="h-9 flex items-center gap-1.5 bg-foreground text-background hover:bg-foreground/90 px-4 rounded-lg text-xs font-medium transition-colors shadow-xs cursor-pointer"
            >
              <Plus size={13} />
              <span>Create First Persona</span>
            </button>
          </div>
        ) : !personasError && filteredPersonas.length === 0 ? (
          <div className="bg-card border border-border rounded-lg p-10 text-center space-y-2">
            <p className="text-xs font-medium text-foreground">
              No personas match &ldquo;{searchQuery}&rdquo;
            </p>
            <button
              type="button"
              onClick={() => setSearchQuery("")}
              className="text-xs text-primary hover:underline cursor-pointer"
            >
              Clear filter
            </button>
          </div>
        ) : !personasError ? (
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
            {filteredPersonas.map((persona: any) => (
              <div
                key={persona.id}
                className="group border border-border rounded-lg bg-card hover:border-foreground/20 transition-all p-5 shadow-xs"
              >
                <div className="flex justify-between items-start gap-3 mb-4">
                  <div className="min-w-0">
                    <h3 className="text-sm font-medium text-foreground mb-1.5 flex items-center gap-2 truncate">
                      {persona.title || persona.name}
                    </h3>
                    <div className="flex flex-wrap gap-1.5">
                      {Array.isArray(persona.target_titles) &&
                      persona.target_titles.length > 0 ? (
                        persona.target_titles.map((t: string, i: number) => (
                          <span
                            key={i}
                            className="px-2 py-0.5 rounded-md bg-muted text-foreground text-xs font-medium border border-border"
                          >
                            {t}
                          </span>
                        ))
                      ) : (
                        <span className="px-2 py-0.5 rounded-md bg-amber-500/10 text-amber-700 dark:text-amber-400 border border-amber-500/20 text-[11px] flex items-center gap-1">
                          <AlertCircle size={11} />
                          Matches by persona title ({persona.title || "Untitled"})
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-1 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 transition-opacity shrink-0">
                    <button
                      type="button"
                      aria-label="Edit persona"
                      onClick={() => openPersonaModal(persona)}
                      className="px-2 py-1 rounded-md bg-muted/60 text-muted-foreground hover:text-foreground hover:bg-muted text-xs font-medium transition-colors cursor-pointer"
                    >
                      Edit
                    </button>
                    {!isPersonaCapped && (
                      <button
                        type="button"
                        aria-label="Duplicate persona"
                        title="Duplicate persona"
                        onClick={() => openPersonaModal(persona, true)}
                        className="w-7 h-7 flex items-center justify-center rounded-md bg-muted/60 text-muted-foreground hover:text-foreground hover:bg-muted transition-colors cursor-pointer"
                      >
                        <Copy size={12} />
                      </button>
                    )}
                    <button
                      type="button"
                      aria-label="Delete persona"
                      disabled={deletingPersonaId === persona.id}
                      onClick={() =>
                        setPersonaToDelete({
                          id: persona.id,
                          title: persona.title || persona.name || "Persona",
                        })
                      }
                      className="w-7 h-7 flex items-center justify-center rounded-md bg-muted/60 text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors cursor-pointer disabled:opacity-50"
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>

                <div className="space-y-4">
                  <div>
                    <div className="mb-1.5">
                      <span className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
                        Pain Points
                      </span>
                    </div>
                    <div className="text-xs text-foreground/90 leading-relaxed flex flex-col gap-1 p-2.5 rounded-lg bg-muted/20 border border-border/50">
                      {Array.isArray(persona.pain_points) &&
                      persona.pain_points.length > 0 ? (
                        persona.pain_points.map((pt: any, i: number) => (
                          <span key={i} className="flex items-start">
                            <span className="mr-1.5 opacity-40">•</span>
                            {pt}
                          </span>
                        ))
                      ) : (
                        <span className="text-muted-foreground italic">
                          None defined
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-3 border-t border-border/50">
                    <div>
                      <div className="mb-1">
                        <span className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
                          Value Prop Override
                        </span>
                      </div>
                      <p className="text-xs text-muted-foreground leading-relaxed line-clamp-2">
                        {persona.value_prop || (
                          <span className="italic">Inherits company default</span>
                        )}
                      </p>
                    </div>

                    <div>
                      <div className="mb-1">
                        <span className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
                          Tone Tweaks
                        </span>
                      </div>
                      <p className="text-xs text-muted-foreground leading-relaxed line-clamp-2">
                        {persona.tone_tweaks || (
                          <span className="italic">No special instructions</span>
                        )}
                      </p>
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>
        ) : null}

        {/* Footer Bridge matching CompanyInfoLinearFlow */}
        {onNavigateTab && (
          <div className="pt-2">
            <button
              type="button"
              onClick={() => onNavigateTab("objections")}
              className="w-full p-4 rounded-xl border border-border bg-card hover:bg-muted/30 transition-colors flex items-center justify-between text-left cursor-pointer group"
            >
              <div>
                <p className="text-xs font-semibold text-foreground">
                  Next Step: Train Objection Playbooks
                </p>
                <p className="text-[11px] text-muted-foreground mt-0.5">
                  Pair your buyer personas with proven rebuttals and test live prospect pushback in Test Drive.
                </p>
              </div>
              <ArrowRight
                size={15}
                className="text-muted-foreground group-hover:text-foreground group-hover:translate-x-0.5 transition-all shrink-0"
              />
            </button>
          </div>
        )}
      </div>

      {/* Modal Injection */}
      <AnimatePresence>
        {isPersonaModalOpen && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 pointer-events-auto">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="fixed inset-0 bg-background/80 backdrop-blur-sm cursor-pointer"
              onClick={attemptCloseModal}
            />
            <motion.div
              role="dialog"
              aria-modal="true"
              aria-labelledby="persona-modal-title"
              initial={{ opacity: 0, scale: 0.98, y: 10 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.98, y: 10 }}
              transition={{ type: "spring", damping: 25, stiffness: 400 }}
              className="relative w-full max-w-[560px] bg-card border border-border rounded-xl shadow-2xl flex flex-col max-h-[85vh] overflow-hidden"
            >
              {/* Header */}
              <div className="shrink-0 px-5 py-4 border-b border-border flex justify-between items-center bg-card z-10">
                <div className="flex items-center gap-2.5">
                  <div className="w-7 h-7 rounded-lg bg-muted/60 border border-border/40 flex items-center justify-center text-foreground/80">
                    <Users className="w-3.5 h-3.5" />
                  </div>
                  <h3 id="persona-modal-title" className="text-sm font-medium text-foreground">
                    {editingPersonaId ? "Edit Persona" : "New Persona"}
                  </h3>
                </div>
                <button
                  type="button"
                  onClick={attemptCloseModal}
                  aria-label="Close modal"
                  className="w-7 h-7 flex items-center justify-center rounded-md hover:bg-muted text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                >
                  <X size={15} />
                </button>
              </div>

              {/* Body */}
              <div className="flex-1 overflow-y-auto custom-scrollbar p-5 space-y-4 bg-card text-xs">
                {formError && (
                  <div className="p-2.5 rounded-lg border border-destructive/30 bg-destructive/10 text-destructive text-xs">
                    {formError}
                  </div>
                )}

                <div className="space-y-4">
                  <div>
                    <div className="flex items-center justify-between mb-1.5">
                      <label htmlFor="persona-title-input" className="block text-xs font-medium text-foreground">
                        Persona Name <span className="text-destructive">*</span>
                      </label>
                      <span className="text-[11px] font-mono text-muted-foreground">
                        {personaForm.title.length}/255
                      </span>
                    </div>
                    <input
                      id="persona-title-input"
                      type="text"
                      autoFocus
                      maxLength={255}
                      disabled={isSaving}
                      value={personaForm.title}
                      onChange={(e) =>
                        setPersonaForm((prev) => ({ ...prev, title: e.target.value }))
                      }
                      className="w-full bg-background border border-border rounded-lg px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring transition-colors disabled:opacity-50"
                      placeholder="e.g. Enterprise Sales VP"
                    />
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1.5 gap-2">
                      <label htmlFor="persona-titles-input" className="block text-xs font-medium text-foreground">
                        Target Job Titles{" "}
                        <span className="text-muted-foreground font-normal ml-1">
                          (Comma separated, used for automatic lead matching)
                        </span>
                      </label>
                      <span className="text-[11px] font-mono text-muted-foreground shrink-0">
                        {personaForm.target_titles.length}/1000
                      </span>
                    </div>
                    <input
                      id="persona-titles-input"
                      type="text"
                      maxLength={1000}
                      disabled={isSaving}
                      value={personaForm.target_titles}
                      onChange={(e) =>
                        setPersonaForm((prev) => ({
                          ...prev,
                          target_titles: e.target.value,
                        }))
                      }
                      className="w-full bg-background border border-border rounded-lg px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring transition-colors disabled:opacity-50"
                      placeholder="e.g. VP Sales, CRO, Head of Sales"
                    />
                  </div>
                </div>

                <div className="w-full h-px bg-border/60 my-2" />

                <div className="space-y-4">
                  <div>
                    <div className="flex items-center justify-between mb-1.5 gap-2">
                      <label htmlFor="persona-pains-input" className="block text-xs font-medium text-foreground">
                        Pain Points{" "}
                        <span className="text-muted-foreground font-normal ml-1">
                          (One per line)
                        </span>
                      </label>
                      <span className="text-[11px] font-mono text-muted-foreground shrink-0">
                        {personaForm.pain_points.length}/5000
                      </span>
                    </div>
                    <textarea
                      id="persona-pains-input"
                      maxLength={5000}
                      disabled={isSaving}
                      value={personaForm.pain_points}
                      onChange={(e) =>
                        setPersonaForm((prev) => ({
                          ...prev,
                          pain_points: e.target.value,
                        }))
                      }
                      className="w-full bg-background border border-border rounded-lg px-3 py-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring transition-colors h-24 resize-none leading-relaxed disabled:opacity-50"
                      placeholder={
                        "e.g. Reps burning 10 hours a week on manual research.\nCold email conversion is flatlining."
                      }
                    />
                  </div>

                  <div className="grid grid-cols-1 gap-4">
                    <div>
                      <div className="flex items-center justify-between mb-1.5">
                        <label htmlFor="persona-vp-input" className="block text-xs font-medium text-foreground">
                          Value Prop Override{" "}
                          <span className="text-muted-foreground font-normal ml-1">
                            (Optional)
                          </span>
                        </label>
                        <span className="text-[11px] font-mono text-muted-foreground">
                          {personaForm.value_prop.length}/5000
                        </span>
                      </div>
                      <textarea
                        id="persona-vp-input"
                        maxLength={5000}
                        disabled={isSaving}
                        value={personaForm.value_prop}
                        onChange={(e) =>
                          setPersonaForm((prev) => ({
                            ...prev,
                            value_prop: e.target.value,
                          }))
                        }
                        className="w-full bg-background border border-border rounded-lg px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring transition-colors h-16 resize-none leading-relaxed disabled:opacity-50"
                        placeholder="Why does this specific persona care about your product?"
                      />
                    </div>
                    <div>
                      <div className="flex items-center justify-between mb-1.5">
                        <label htmlFor="persona-tone-input" className="block text-xs font-medium text-foreground">
                          Tone Tweaks{" "}
                          <span className="text-muted-foreground font-normal ml-1">
                            (Optional)
                          </span>
                        </label>
                        <span className="text-[11px] font-mono text-muted-foreground">
                          {personaForm.tone_tweaks.length}/5000
                        </span>
                      </div>
                      <textarea
                        id="persona-tone-input"
                        maxLength={5000}
                        disabled={isSaving}
                        value={personaForm.tone_tweaks}
                        onChange={(e) =>
                          setPersonaForm((prev) => ({
                            ...prev,
                            tone_tweaks: e.target.value,
                          }))
                        }
                        className="w-full bg-background border border-border rounded-lg px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring transition-colors h-16 resize-none leading-relaxed disabled:opacity-50"
                        placeholder="e.g. Extremely concise, direct, highly metric-driven."
                      />
                    </div>
                  </div>
                </div>
              </div>

              {/* Footer */}
              <div className="shrink-0 px-5 py-3.5 border-t border-border bg-muted/20 flex justify-between items-center gap-2 z-10">
                <span className="text-[11px] text-muted-foreground hidden sm:inline">
                  Press <kbd className="px-1 py-0.5 rounded bg-muted border border-border text-[11px] font-mono">Esc</kbd> to cancel · <kbd className="px-1 py-0.5 rounded bg-muted border border-border text-[11px] font-mono">⌘S</kbd> to save
                </span>
                <div className="flex items-center gap-2 ml-auto">
                  <button
                    type="button"
                    disabled={isSaving}
                    onClick={attemptCloseModal}
                    className="px-3 py-1.5 rounded-lg text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-muted transition-colors cursor-pointer disabled:opacity-50"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={isSaving || !personaForm.title.trim()}
                    onClick={handleSavePersona}
                    className="bg-foreground text-background hover:bg-foreground/90 px-4 py-1.5 rounded-lg text-xs font-medium transition-colors shadow-xs cursor-pointer disabled:opacity-50 flex items-center gap-1.5"
                  >
                    {isSaving ? (
                      <>
                        <div className="w-3 h-3 rounded-full border-2 border-background border-t-transparent animate-spin" />
                        <span>Saving...</span>
                      </>
                    ) : (
                      <span>Save Persona</span>
                    )}
                  </button>
                </div>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      <ConfirmModal
        isOpen={!!personaToDelete}
        title="Delete Persona"
        description={`Are you sure you want to delete "${personaToDelete?.title || "this persona"}"? AI outreach will stop using its overrides.`}
        confirmLabel="Delete Persona"
        onConfirm={confirmDelete}
        onCancel={() => setPersonaToDelete(null)}
      />

      <ConfirmModal
        isOpen={confirmDiscardOpen}
        title="Discard Unsaved Persona Edits?"
        description="You have unsaved changes in this persona form. Closing now will discard them."
        confirmLabel="Discard Changes"
        onConfirm={() => {
          setConfirmDiscardOpen(false);
          setIsPersonaModalOpen(false);
        }}
        onCancel={() => setConfirmDiscardOpen(false)}
      />
    </>
  );
}
