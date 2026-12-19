import { useState, useEffect, useRef } from 'react';
import { AlertTriangle, Check, X } from 'lucide-react';

interface VariableFillModalProps {
  isOpen: boolean;
  onClose: () => void;
  text: string;
  onApplyAndSend: (resolvedText: string) => void;
  defaultValues?: Record<string, string>;
}

const BRACKET_PLACEHOLDER_PATTERN =
  /\[(\s*(?:first[\s_-]*name|last[\s_-]*name|full[\s_-]*name|name|company|company[\s_-]*name|prospect|lead|title|role|job|industry|insert[\s_-]*[^\]]+|your[\s_-]*name|my[\s_-]*name|link|url|website|calendar[\s_-]*link)\s*)\]/gi;

export function VariableFillModal({
  isOpen,
  onClose,
  text,
  onApplyAndSend,
  defaultValues = {},
}: VariableFillModalProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const previousActiveElement = useRef<HTMLElement | null>(null);
  const defaultValuesRef = useRef<Record<string, string>>(defaultValues);
  defaultValuesRef.current = defaultValues;

  const [variables, setVariables] = useState<string[]>([]);
  const [values, setValues] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!isOpen) {
      if (
        previousActiveElement.current &&
        document.contains(previousActiveElement.current) &&
        typeof previousActiveElement.current.focus === "function"
      ) {
        previousActiveElement.current.focus({ preventScroll: true });
      }
      previousActiveElement.current = null;
      return;
    }

    previousActiveElement.current = document.activeElement as HTMLElement | null;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }

      if (e.key === 'Tab' && containerRef.current) {
        const focusable = Array.from(
          containerRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"]):not([disabled])'
          )
        ).filter((el) => el.offsetParent !== null);

        if (focusable.length === 0) {
          e.preventDefault();
          return;
        }

        const first = focusable[0];
        const last = focusable[focusable.length - 1];

        if (e.shiftKey) {
          if (document.activeElement === first || !containerRef.current.contains(document.activeElement)) {
            e.preventDefault();
            last.focus();
          }
        } else {
          if (document.activeElement === last || !containerRef.current.contains(document.activeElement)) {
            e.preventDefault();
            first.focus();
          }
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isOpen, onClose]);

  useEffect(() => {
    if (!isOpen) return;
    // Support {{variable}}, {{ variable | fallback }}, and [Bracket Placeholder]
    const mustacheMatches = Array.from(text.matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*(?:\|([^}]+))?\}\}/g));
    const bracketMatches = Array.from(text.matchAll(BRACKET_PLACEHOLDER_PATTERN));

    const fallbacks: Record<string, string> = {};
    mustacheMatches.forEach((m) => {
      if (m[1] && m[2] && !fallbacks[m[1]]) {
        fallbacks[m[1]] = m[2].trim();
      }
    });

    const orderedVars = [
      ...mustacheMatches.map((m) => m[1]),
      ...bracketMatches.map((m) => `[${m[1].trim()}]`),
    ];
    const unique = Array.from(new Set(orderedVars));
    setVariables(unique);

    const defaultsSnapshot = defaultValuesRef.current || {};
    setValues((prev) => {
      const next: Record<string, string> = {};
      unique.forEach((v) => {
        if (prev[v] !== undefined && prev[v] !== '') {
          next[v] = prev[v];
        } else {
          const normalizedKey = v.replace(/^\[|\]$/g, '').toLowerCase().replace(/[\s-]+/g, '_');
          next[v] = defaultsSnapshot[v] || defaultsSnapshot[normalizedKey] || fallbacks[v] || '';
        }
      });
      return next;
    });
  }, [isOpen, text]);

  if (!isOpen) return null;

  const allResolved = variables.every((v) => Boolean((values[v] || '').trim()));

  const handleApply = () => {
    // Replace {{ var | fallback }} and [Bracket] placeholders cleanly
    const afterMustache = text.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*(?:\|([^}]+))?\}\}/g, (_match, varName, fallback) => {
      return (values[varName] || defaultValuesRef.current[varName] || (fallback ? String(fallback).trim() : '') || `{{${varName}}}`).trim();
    });
    const resolved = afterMustache.replace(BRACKET_PLACEHOLDER_PATTERN, (fullMatch, inner) => {
      const key = `[${String(inner).trim()}]`;
      const norm = String(inner).trim().toLowerCase().replace(/[\s-]+/g, '_');
      return (values[key] || defaultValuesRef.current[norm] || fullMatch).trim();
    });
    onApplyAndSend(resolved);
  };

  return (
    <div 
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-background/80 backdrop-blur-xs animate-in fade-in duration-200"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div 
        ref={containerRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="var-modal-title"
        className="w-full max-w-md rounded-xl bg-card border border-border p-5 shadow-2xl space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-lg bg-warning/10 border border-warning/20 flex items-center justify-center text-warning">
              <AlertTriangle size={18} />
            </div>
            <div>
              <h3 id="var-modal-title" className="text-sm font-bold text-foreground">
                Unresolved Template Variables
              </h3>
              <p className="text-xs text-muted-foreground">
                Fill in bracketed variables before sending to the prospect.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            className="text-muted-foreground hover:text-foreground p-1 rounded-lg transition-colors cursor-pointer focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none"
          >
            <X size={16} />
          </button>
        </div>

        <div className="space-y-2.5 py-1 max-h-60 overflow-y-auto custom-scrollbar">
          {variables.map((variable, idx) => {
            const inputId = `var-fill-input-${idx}`;
            return (
              <div key={variable} className="space-y-1">
                <label htmlFor={inputId} className="text-xs font-semibold text-foreground flex items-center justify-between">
                  <code className="text-xs font-mono bg-muted px-1.5 py-0.5 rounded-md text-primary">
                    {variable.startsWith('[') ? variable : `{{${variable}}}`}
                  </code>
                  <span className="text-xs text-muted-foreground">Field</span>
                </label>
                <input
                  id={inputId}
                  type="text"
                  value={values[variable] || ''}
                  onChange={(e) =>
                    setValues((prev) => ({ ...prev, [variable]: e.target.value }))
                  }
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && allResolved) {
                      e.preventDefault();
                      handleApply();
                    }
                  }}
                  placeholder={`Value for ${variable}...`}
                  className="w-full bg-background border border-border rounded-lg px-3 py-1.5 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-primary focus:border-primary transition-all"
                  autoFocus={variable === variables[0]}
                />
              </div>
            );
          })}
        </div>

        <div className="pt-2 border-t border-border flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-1.5 rounded-lg text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-muted transition-colors cursor-pointer focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none"
          >
            Review Draft
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => onApplyAndSend(text)}
              className="px-3 py-1.5 rounded-lg text-xs font-medium text-muted-foreground hover:text-foreground border border-border transition-colors cursor-pointer focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none"
            >
              Send Unresolved
            </button>
            <button
              type="button"
              disabled={!allResolved}
              onClick={handleApply}
              className="px-4 py-1.5 rounded-lg text-xs font-semibold bg-primary hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed text-primary-foreground shadow-xs flex items-center gap-1.5 cursor-pointer transition-all focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none"
            >
              <Check size={13} />
              <span>Fill &amp; Send</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
