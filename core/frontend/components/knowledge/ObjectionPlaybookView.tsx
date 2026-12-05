import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import {
  Plus,
  Trash2,
  Search,
  Copy,
  RefreshCw,
  ArrowRight,
  RotateCcw,
} from "lucide-react";
import { toast } from "sonner";
import { fetchWithAuth } from "@/lib/apiClient";
import { ElesiumLogo } from "@/components/ElesiumLogo";
import { ConfirmModal } from "@/components/ConfirmModal";
import { TestDriveSimulator } from "./TestDriveSimulator";
import type { Objection } from "./knowledge.types";

const STARTER_PLAYBOOKS = [
  {
    trigger: "Too expensive",
    rebuttal:
      "Acknowledge budget priorities first, then pivot to cost-of-inaction: compare the hours spent on manual outreach each week against one qualified meeting recovered through automated personalization.",
  },
  {
    trigger: "Wrong timing",
    rebuttal:
      "Validate their current sprint/quarter focus without pushing a demo today. Share one concise 2-sentence takeaway relevant to their roadmap and ask permission to share a quick benchmark next month.",
  },
  {
    trigger: "Using competitor",
    rebuttal:
      "Respect their existing tooling choice, ask what workflow gap they still handle manually alongside it, and offer a side-by-side comparison focused only on reply quality and account safety.",
  },
];

interface EditableObjection {
  id: string;
  name: string;
  rebuttal: string;
  isNew?: boolean;
}

export function ObjectionPlaybookView({
  objections,
  objectionsError,
  isObjectionsLoading,
  mutateObjections,
  mutatePersonas,
  personas = [],
  onDirtyChange,
  onNavigateTab,
}: {
  objections: Objection[];
  objectionsError?: any;
  isObjectionsLoading: boolean;
  mutateObjections: (data?: any, shouldRevalidate?: boolean) => Promise<any> | void;
  mutatePersonas?: () => void;
  personas?: any[];
  onDirtyChange?: (dirty: boolean) => void;
  onNavigateTab?: (tabId: string) => void;
}) {
  const [selected, setSelected] = useState<EditableObjection | null>(null);
  const [baseline, setBaseline] = useState<{ name: string; rebuttal: string } | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const [objectionToDelete, setObjectionToDelete] = useState<Objection | null>(null);
  const [pendingSelect, setPendingSelect] = useState<EditableObjection | null>(null);
  const [isTestDriveOpen, setIsTestDriveOpen] = useState(false);
  const editorPanelRef = useRef<HTMLDivElement | null>(null);

  const list: Objection[] = useMemo(
    () => (Array.isArray(objections) ? objections : []),
    [objections]
  );

  const isDirty = useMemo(() => {
    if (!selected) return false;
    if (selected.isNew) {
      return Boolean(selected.name.trim() || selected.rebuttal.trim());
    }
    if (!baseline) return false;
    return selected.name !== baseline.name || selected.rebuttal !== baseline.rebuttal;
  }, [selected, baseline]);

  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  // Warn browser unload if unsaved playbook edits exist
  useEffect(() => {
    if (!isDirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [isDirty]);

  // Keep selected synced with SWR deletions when untouched
  useEffect(() => {
    if (!selected || selected.isNew) return;
    const match = list.find((o) => o.id === selected.id);
    if (!match) {
      setSelected(null);
      setBaseline(null);
    } else if (!isDirty) {
      if (match.name !== selected.name || match.rebuttal !== selected.rebuttal) {
        setSelected({ id: match.id, name: match.name, rebuttal: match.rebuttal });
        setBaseline({ name: match.name, rebuttal: match.rebuttal });
      }
    }
  }, [list, selected, isDirty]);

  const filteredList = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (o) =>
        (o.name || "").toLowerCase().includes(q) ||
        (o.rebuttal || "").toLowerCase().includes(q)
    );
  }, [list, searchQuery]);

  const scrollEditorOnMobile = () => {
    if (typeof window !== "undefined" && window.innerWidth < 1024) {
      editorPanelRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  const selectObjection = useCallback(
    (next: EditableObjection, force = false) => {
      if (!force && isDirty && selected?.id !== next.id) {
        setPendingSelect(next);
        return;
      }
      setSelected(next);
      setBaseline(next.isNew ? { name: "", rebuttal: "" } : { name: next.name, rebuttal: next.rebuttal });
      scrollEditorOnMobile();
    },
    [isDirty, selected?.id]
  );

  const openNewDraft = (starter?: { trigger: string; rebuttal: string }) => {
    const draft: EditableObjection = {
      id: `draft-${Date.now()}`,
      name: starter?.trigger || "",
      rebuttal: starter?.rebuttal || "",
      isNew: true,
    };
    selectObjection(draft);
  };

  const handleDuplicate = (obj: Objection) => {
    const draft: EditableObjection = {
      id: `draft-${Date.now()}`,
      name: `${obj.name || "Playbook"} (Variant)`.slice(0, 500),
      rebuttal: obj.rebuttal || "",
      isNew: true,
    };
    selectObjection(draft);
  };

  const handleSave = useCallback(async () => {
    if (!selected || isSaving) return;
    const triggerClean = selected.name.trim();
    const playbookClean = selected.rebuttal.trim();

    if (!triggerClean) {
      toast.error("Please enter a trigger phrase (e.g. 'Too expensive').");
      return;
    }
    if (!playbookClean) {
      toast.error("Please enter an AI response strategy before saving.");
      return;
    }

    setIsSaving(true);
    try {
      const isCreate = Boolean(selected.isNew);
      const url = isCreate
        ? "/api/assets/knowledge/objections"
        : `/api/assets/knowledge/objections/${selected.id}`;
      const res = await fetchWithAuth(url, {
        method: isCreate ? "POST" : "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          trigger: triggerClean,
          playbook: playbookClean,
        }),
      });

      if (!res.ok) {
        let detail = isCreate ? "Failed to create playbook" : "Failed to update playbook";
        try {
          const err = await res.json();
          detail = err.detail || detail;
        } catch {}
        toast.error(detail);
        return;
      }

      const data = await res.json().catch(() => ({}));
      const savedObj = data?.objection || data || {};
      const resolvedId = String(savedObj.id || (isCreate ? "" : selected.id));
      const resolvedName = String(savedObj.name || savedObj.trigger || triggerClean);
      const resolvedRebuttal = String(savedObj.rebuttal || savedObj.playbook || playbookClean);

      if (resolvedId) {
        setSelected({ id: resolvedId, name: resolvedName, rebuttal: resolvedRebuttal });
        setBaseline({ name: resolvedName, rebuttal: resolvedRebuttal });
      }
      toast.success(isCreate ? "Playbook created!" : "Playbook updated!");
      mutateObjections();
      mutatePersonas?.();
    } catch {
      toast.error("Error communicating with server while saving playbook.");
    } finally {
      setIsSaving(false);
    }
  }, [isSaving, mutateObjections, mutatePersonas, selected]);

  const handleRevert = useCallback(() => {
    if (!selected) return;
    if (selected.isNew) {
      setSelected(null);
      setBaseline(null);
      return;
    }
    if (baseline) {
      setSelected({ id: selected.id, name: baseline.name, rebuttal: baseline.rebuttal });
    }
  }, [baseline, selected]);

  // Ctrl/Cmd+S save + Escape revert when editor active
  useEffect(() => {
    if (!selected) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isTestDriveOpen || objectionToDelete || pendingSelect) return;
      if (
        typeof document !== "undefined" &&
        document.querySelector('[role="dialog"][aria-modal="true"]')
      ) {
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        handleSave();
      } else if (e.key === "Escape" && (isDirty || selected.isNew)) {
        e.preventDefault();
        e.stopPropagation();
        const wasBlankNew = Boolean(selected.isNew && !isDirty);
        handleRevert();
        toast.info(
          wasBlankNew ? "Closed blank playbook draft" : "Reverted unsaved playbook edits"
        );
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    selected,
    isDirty,
    isTestDriveOpen,
    objectionToDelete,
    pendingSelect,
    handleSave,
    handleRevert,
  ]);

  const confirmDeleteObjection = async () => {
    if (!objectionToDelete) return;
    const target = objectionToDelete;
    setObjectionToDelete(null);

    try {
      const res = await fetchWithAuth(`/api/assets/knowledge/objections/${target.id}`, {
        method: "DELETE",
      });
      if (res.ok) {
        toast.success(`Playbook "${target.name}" deleted!`);
        if (selected?.id === target.id) {
          setSelected(null);
          setBaseline(null);
        }
        mutateObjections();
        mutatePersonas?.();
      } else {
        let detail = "Failed to delete playbook";
        try {
          const err = await res.json();
          detail = err.detail || detail;
        } catch {}
        toast.error(detail);
      }
    } catch {
      toast.error("Error deleting playbook");
    }
  };

  return (
    <div className="space-y-6">
      {/* Congruent Section Header matching CompanyInfoLinearFlow */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold tracking-tight text-foreground">
              Objection Playbook
            </h2>
            {list.length > 0 && (
              <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium bg-primary/10 text-primary border border-primary/20">
                {list.length} Playbook{list.length === 1 ? "" : "s"}
              </span>
            )}
          </div>
          <p className="text-xs text-muted-foreground leading-relaxed">
            Define structured rebuttals for pricing, timing, and competitor pushbacks used across AI replies and Inbox Ghostwriter.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <TestDriveSimulator
            personas={personas}
            onOpenChange={setIsTestDriveOpen}
            triggerClassName="h-9 flex items-center gap-1.5 px-3 rounded-lg border border-border bg-card hover:bg-muted text-xs text-foreground font-medium transition-colors cursor-pointer shrink-0 whitespace-nowrap"
          />
          <button
            type="button"
            onClick={() => openNewDraft()}
            className="h-9 bg-foreground text-background hover:bg-foreground/90 rounded-lg px-3.5 text-xs font-medium flex items-center gap-1.5 transition-colors shadow-xs cursor-pointer whitespace-nowrap shrink-0"
          >
            <Plus size={14} />
            <span>New Playbook</span>
          </button>
        </div>
      </div>

      {/* Error Banner */}
      {objectionsError && (
        <div className="p-4 rounded-xl border border-destructive/30 bg-destructive/10 text-left flex items-center justify-between gap-4">
          <div className="space-y-1">
            <p className="text-xs font-medium text-destructive">Failed to load objection playbooks</p>
            <p className="text-xs text-muted-foreground leading-relaxed">
              The knowledge service returned an error while fetching your playbooks.
            </p>
          </div>
          <button
            type="button"
            onClick={() => mutateObjections()}
            className="px-3 py-1.5 rounded-lg text-xs font-medium border border-border bg-background hover:bg-muted text-foreground flex items-center gap-1.5 shrink-0 cursor-pointer transition-colors"
          >
            <RefreshCw size={12} />
            <span>Retry</span>
          </button>
        </div>
      )}

      {/* Split Master-Detail Panel */}
      <div className="grid grid-cols-1 lg:grid-cols-[300px_1fr] gap-4 min-h-[540px]">
        {/* LEFT SIDEBAR: Battle Playbooks */}
        <div className="bg-card border border-border rounded-lg shadow-xs flex flex-col overflow-hidden">
          <div className="p-3.5 border-b border-border space-y-2.5 bg-card">
            <div className="flex justify-between items-center">
              <div>
                <h3 className="text-xs font-semibold text-foreground tracking-tight">
                  Battle Playbooks
                </h3>
                <p className="text-[11px] text-muted-foreground">
                  {list.length} active{selected?.isNew ? " · 1 draft" : ""}
                </p>
              </div>
              <button
                type="button"
                onClick={() => openNewDraft()}
                className="bg-muted hover:bg-muted/80 border border-border text-foreground rounded-md px-2.5 py-1 text-xs font-medium flex items-center gap-1 transition-colors cursor-pointer"
              >
                <Plus size={12} />
                <span>Add</span>
              </button>
            </div>

            {list.length >= 2 && (
              <div className="relative">
                <Search
                  size={12}
                  className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none"
                />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search triggers or rebuttals..."
                  aria-label="Search objection playbooks"
                  className="w-full h-8 bg-background border border-border rounded-md pl-7 pr-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                />
              </div>
            )}
          </div>

          <div className="flex-1 overflow-y-auto custom-scrollbar p-2.5 space-y-1.5">
            {isObjectionsLoading ? (
              [1, 2, 3, 4].map((i) => (
                <div key={i} className="h-14 w-full bg-muted/30 rounded-lg motion-safe:animate-pulse" />
              ))
            ) : list.length === 0 && !selected?.isNew ? (
              <div className="flex flex-col items-center justify-center flex-1 py-12 px-3 text-center h-full">
                <p className="text-xs font-medium text-foreground mb-1">No playbooks yet</p>
                <p className="text-[11px] text-muted-foreground mb-3 leading-relaxed">
                  Add your first counter-strategy or pick a starter below.
                </p>
                <button
                  type="button"
                  onClick={() => openNewDraft()}
                  className="px-3 py-1.5 bg-foreground text-background hover:bg-foreground/90 rounded-lg text-xs font-medium transition-colors shadow-xs cursor-pointer"
                >
                  Create Playbook
                </button>
              </div>
            ) : filteredList.length === 0 && !selected?.isNew ? (
              <div className="py-10 px-3 text-center space-y-1.5">
                <p className="text-xs text-muted-foreground">No matching playbooks</p>
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  className="text-xs text-primary hover:underline cursor-pointer"
                >
                  Clear search
                </button>
              </div>
            ) : (
              <>
                {selected?.isNew && (
                  <div className="p-3 rounded-lg border border-primary/40 bg-primary/5 border-l-2 border-l-primary text-xs">
                    <p className="text-xs font-medium text-foreground truncate">
                      {selected.name || "Untitled Draft"}
                    </p>
                    <p className="text-[11px] text-primary mt-0.5 truncate">
                      Unsaved draft
                    </p>
                  </div>
                )}

                {filteredList.map((obj) => (
                  <div
                    key={obj.id}
                    role="button"
                    tabIndex={0}
                    onClick={() =>
                      selectObjection({ id: obj.id, name: obj.name, rebuttal: obj.rebuttal })
                    }
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        selectObjection({ id: obj.id, name: obj.name, rebuttal: obj.rebuttal });
                      }
                    }}
                    className={`group p-3 rounded-lg cursor-pointer transition-all border text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${
                      selected?.id === obj.id
                        ? "bg-card border-border text-foreground shadow-xs border-l-2 border-l-foreground"
                        : "border-transparent hover:bg-muted/40 text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex-1 min-w-0">
                        <p className="text-xs font-medium text-foreground truncate">
                          {obj.name || "Untitled Objection"}
                        </p>
                        <p className="text-[11px] text-muted-foreground mt-0.5 truncate">
                          {obj.rebuttal?.trim() || "No strategy defined"}
                        </p>
                      </div>
                      <div className="flex items-center gap-0.5 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 transition-opacity shrink-0">
                        <button
                          type="button"
                          aria-label="Duplicate playbook"
                          title="Duplicate playbook"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDuplicate(obj);
                          }}
                          className="p-1 rounded-md hover:bg-muted text-muted-foreground hover:text-foreground cursor-pointer"
                        >
                          <Copy size={12} />
                        </button>
                        <button
                          type="button"
                          aria-label="Delete playbook"
                          title="Delete playbook"
                          onClick={(e) => {
                            e.stopPropagation();
                            setObjectionToDelete(obj);
                          }}
                          className="p-1 rounded-md hover:bg-destructive/10 text-muted-foreground hover:text-destructive cursor-pointer"
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </>
            )}
          </div>
        </div>

        {/* RIGHT PANEL: Playbook Editor */}
        <div
          ref={editorPanelRef}
          className="bg-card border border-border rounded-lg shadow-xs overflow-hidden flex flex-col"
        >
          {selected ? (
            <div className="flex-1 flex flex-col">
              {/* Status bar */}
              <div className="px-5 py-2.5 border-b border-border flex items-center justify-between gap-2 bg-muted/20 text-xs">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider shrink-0">
                    {selected.isNew ? "New Draft" : "Editing"}
                  </span>
                  <span className="text-border">/</span>
                  <span className="text-xs font-medium text-foreground truncate">
                    {selected.name || "Untitled Playbook"}
                  </span>
                </div>
                {isDirty && (
                  <span className="text-[11px] font-medium text-amber-700 dark:text-amber-400 shrink-0">
                    Unsaved changes
                  </span>
                )}
              </div>

              <div className="p-5 flex flex-col gap-4 flex-1 overflow-y-auto custom-scrollbar">
                {/* Trigger Phrase */}
                <div className="bg-background border border-border rounded-lg p-3.5 shadow-2xs">
                  <div className="flex items-center justify-between mb-1.5">
                    <label
                      htmlFor="objection-trigger-input"
                      className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider block"
                    >
                      Trigger Phrase <span className="text-muted-foreground/70 normal-case font-normal">(Comma-separated variants supported)</span>
                    </label>
                    <span className="text-[11px] font-mono text-muted-foreground">
                      {selected.name.length}/500
                    </span>
                  </div>
                  <input
                    id="objection-trigger-input"
                    type="text"
                    autoFocus={selected.isNew}
                    maxLength={500}
                    disabled={isSaving}
                    className="w-full bg-transparent text-sm font-medium text-foreground focus:outline-none placeholder:text-muted-foreground/60 disabled:opacity-50"
                    value={selected.name}
                    onChange={(e) =>
                      setSelected({ ...selected, name: e.target.value })
                    }
                    placeholder="e.g. too expensive, no budget right now"
                  />
                </div>

                {/* AI Response Strategy */}
                <div className="flex-1 bg-background border border-border rounded-lg p-3.5 flex flex-col">
                  <div className="flex justify-between items-center mb-2">
                    <label
                      htmlFor="objection-playbook-input"
                      className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider flex items-center gap-1.5"
                    >
                      <ElesiumLogo size={12} />
                      <span>AI Response Strategy</span>
                    </label>
                  </div>
                  <textarea
                    id="objection-playbook-input"
                    maxLength={5000}
                    disabled={isSaving}
                    className="flex-1 w-full bg-transparent text-xs focus:outline-none resize-none leading-relaxed text-foreground placeholder:text-muted-foreground/60 disabled:opacity-50 min-h-[220px]"
                    value={selected.rebuttal}
                    onChange={(e) =>
                      setSelected({ ...selected, rebuttal: e.target.value })
                    }
                    placeholder="Instructions for how the AI should counter this objection, proof points to cite, and pivot question..."
                  />

                  <div className="flex items-center justify-between gap-3 mt-3 pt-3 border-t border-border/50">
                    <p className="text-[11px] text-muted-foreground">
                      Be specific. Cite real proof points and close with a low-pressure discovery question.
                    </p>
                    <div
                      className={`text-[11px] font-mono shrink-0 ${
                        selected.rebuttal.length > 4800
                          ? "text-destructive font-medium"
                          : "text-muted-foreground"
                      }`}
                    >
                      {selected.rebuttal.length}/5000
                    </div>
                  </div>
                </div>
              </div>

              <div className="p-3.5 border-t border-border flex flex-wrap justify-between items-center gap-2 bg-muted/20 mt-auto">
                <div className="flex items-center gap-1.5">
                  {selected.isNew ? (
                    <button
                      type="button"
                      disabled={isSaving}
                      onClick={handleRevert}
                      className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-muted px-3 py-1.5 rounded-lg transition-colors cursor-pointer"
                    >
                      <span>Cancel Draft</span>
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        disabled={isSaving}
                        onClick={() =>
                          setObjectionToDelete({
                            id: selected.id,
                            name: selected.name,
                            rebuttal: selected.rebuttal,
                          })
                        }
                        className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-destructive hover:bg-destructive/10 px-3 py-1.5 rounded-lg transition-colors cursor-pointer"
                      >
                        <Trash2 size={13} />
                        <span>Delete</span>
                      </button>
                      {isDirty && (
                        <button
                          type="button"
                          disabled={isSaving}
                          onClick={handleRevert}
                          className="flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-muted px-2.5 py-1.5 rounded-lg transition-colors cursor-pointer"
                        >
                          <RotateCcw size={12} />
                          <span>Revert</span>
                        </button>
                      )}
                    </>
                  )}
                </div>

                <div className="flex items-center gap-2.5">
                  <span className="text-[11px] text-muted-foreground hidden sm:inline">
                    ⌘S to save
                  </span>
                  <button
                    type="button"
                    disabled={
                      (!isDirty && !selected.isNew) ||
                      isSaving ||
                      !selected.name.trim() ||
                      !selected.rebuttal.trim()
                    }
                    onClick={handleSave}
                    className={`px-4 py-1.5 text-xs font-medium rounded-lg transition-all shadow-xs flex items-center gap-1.5 ${
                      (isDirty || selected.isNew) &&
                      selected.name.trim() &&
                      selected.rebuttal.trim() &&
                      !isSaving
                        ? "bg-foreground text-background hover:bg-foreground/90 cursor-pointer"
                        : "bg-muted text-muted-foreground cursor-not-allowed"
                    } disabled:opacity-60`}
                  >
                    {isSaving ? (
                      <>
                        <div className="w-3.5 h-3.5 rounded-full border-2 border-background border-t-transparent animate-spin" />
                        <span>Saving...</span>
                      </>
                    ) : (
                      <span>{selected.isNew ? "Create Playbook" : "Save Strategy"}</span>
                    )}
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center h-full p-8 text-center flex-1">
              <h3 className="text-sm font-medium text-foreground mb-1">
                Select or Start a Battle Playbook
              </h3>
              <p className="text-xs text-muted-foreground max-w-sm leading-relaxed mb-5">
                Each playbook trains the AI to counter a specific prospect pushback. Pick a starter objection below to customize before saving:
              </p>

              <div className="flex flex-wrap gap-2 justify-center max-w-md mb-6">
                {STARTER_PLAYBOOKS.map((starter) => (
                  <button
                    key={starter.trigger}
                    type="button"
                    onClick={() => openNewDraft(starter)}
                    className="bg-muted/70 hover:bg-muted text-foreground border border-border text-xs px-3 py-1.5 rounded-md font-medium transition-colors cursor-pointer"
                  >
                    + {starter.trigger}
                  </button>
                ))}
              </div>

              <button
                type="button"
                onClick={() => openNewDraft()}
                className="px-3.5 py-1.5 bg-foreground text-background hover:bg-foreground/90 rounded-lg text-xs font-medium transition-all shadow-xs flex items-center gap-1.5 cursor-pointer"
              >
                <Plus size={13} />
                <span>{list.length === 0 ? "Create First Playbook" : "New Blank Playbook"}</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Footer Bridge matching CompanyInfoLinearFlow */}
      {onNavigateTab && (
        <div className="pt-2">
          <button
            type="button"
            onClick={() => onNavigateTab("bayesian_icp")}
            className="w-full p-4 rounded-xl border border-border bg-card hover:bg-muted/30 transition-colors flex items-center justify-between text-left cursor-pointer group"
          >
            <div>
              <p className="text-xs font-semibold text-foreground">
                Next Step: Tune Lead Fit AI
              </p>
              <p className="text-[11px] text-muted-foreground mt-0.5">
                Calibrate Bayesian qualification weights so campaigns prioritize the highest-converting buyers.
              </p>
            </div>
            <ArrowRight
              size={15}
              className="text-muted-foreground group-hover:text-foreground group-hover:translate-x-0.5 transition-all shrink-0"
            />
          </button>
        </div>
      )}

      <ConfirmModal
        isOpen={!!objectionToDelete}
        title="Delete Playbook"
        description={`Are you sure you want to delete "${objectionToDelete?.name || "this playbook"}"? This cannot be undone.`}
        confirmLabel="Delete Playbook"
        onConfirm={confirmDeleteObjection}
        onCancel={() => setObjectionToDelete(null)}
      />

      <ConfirmModal
        isOpen={!!pendingSelect}
        title="Discard Unsaved Playbook Changes?"
        description="Your unsaved changes will be lost if you switch playbooks."
        confirmLabel="Discard Changes"
        onConfirm={() => {
          if (pendingSelect) {
            selectObjection(pendingSelect, true);
          }
          setPendingSelect(null);
        }}
        onCancel={() => setPendingSelect(null)}
      />
    </div>
  );
}
