import React, { useState, useEffect, useRef, useCallback } from "react";
import { motion, useReducedMotion } from "motion/react";
import { RefreshCw, X, AlertTriangle, CheckCircle2 } from "lucide-react";
import { toast } from "sonner";
import { fetchWithAuth } from "@/lib/apiClient";
import { cn } from "@/lib/utils";

export interface ShieldVerificationPillar {
  id: string;
  name: string;
  status: "pass" | "warn" | "fail";
  summary: string;
  metrics: Record<string, any>;
}

export interface ShieldVerificationResult {
  certificate_id: string;
  account_id: string;
  account_name: string;
  timestamp: string;
  overall_status: string;
  overall_score: number;
  checks: ShieldVerificationPillar[];
}

export interface AccountShieldModalProps {
  isOpen: boolean;
  onClose: () => void;
  accountId?: string | null;
  accountName?: string;
}

export function AccountShieldVerificationModal({
  isOpen,
  onClose,
  accountId,
  accountName = "LinkedIn Sender",
}: AccountShieldModalProps) {
  const [isScanning, setIsScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [verificationData, setVerificationData] = useState<ShieldVerificationResult | null>(null);
  const isMountedRef = useRef(true);
  const modalContainerRef = useRef<HTMLDivElement>(null);
  const previousActiveElement = useRef<HTMLElement | null>(null);
  const prefersReducedMotion = useReducedMotion();

  const runSecurityScan = useCallback(async () => {
    if (!accountId || accountId === "sim-account") {
      setError("Connect a live LinkedIn account to run a real-time security check.");
      return;
    }

    setIsScanning(true);
    setError(null);
    try {
      const res = await fetchWithAuth(`/api/elein/accounts/${accountId}/shield-verification`, {
        method: "POST",
      });
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        throw new Error(err?.detail || "Security check failed");
      }
      const result: ShieldVerificationResult = await res.json();
      if (!isMountedRef.current) return;
      setVerificationData(result);
    } catch (err: any) {
      if (!isMountedRef.current) return;
      setError(err?.message || "Unable to fetch live security checks.");
      toast.error(err?.message || "Security check failed");
    } finally {
      if (isMountedRef.current) {
        setIsScanning(false);
      }
    }
  }, [accountId]);

  useEffect(() => {
    isMountedRef.current = true;
    if (isOpen) {
      runSecurityScan();
    }
    return () => {
      isMountedRef.current = false;
    };
  }, [isOpen, runSecurityScan]);

  useEffect(() => {
    if (!isOpen) return;
    previousActiveElement.current = document.activeElement as HTMLElement | null;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isScanning) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key === "Tab" && modalContainerRef.current) {
        const focusable = Array.from(
          modalContainerRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [tabindex]:not([tabindex="-1"]):not([disabled])'
          )
        ).filter((el) => el.offsetParent !== null);
        if (focusable.length === 0) {
          e.preventDefault();
          return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      if (
        previousActiveElement.current &&
        document.contains(previousActiveElement.current) &&
        typeof previousActiveElement.current.focus === "function"
      ) {
        previousActiveElement.current.focus({ preventScroll: true });
      }
    };
  }, [isOpen, isScanning, onClose]);

  if (!isOpen) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="shield-modal-title"
      onClick={() => { if (!isScanning) onClose(); }}
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs"
    >
      <motion.div
        ref={modalContainerRef}
        initial={prefersReducedMotion ? { opacity: 1 } : { opacity: 0, scale: 0.98 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.98 }}
        transition={{ duration: prefersReducedMotion ? 0 : 0.14 }}
        onClick={(e) => e.stopPropagation()}
        className="relative w-full max-w-2xl max-h-[85dvh] bg-card border border-border rounded-xl shadow-2xl flex flex-col overflow-hidden text-foreground"
      >
        {/* Header */}
        <div className="px-6 py-5 border-b border-border flex items-center justify-between gap-4 shrink-0">
          <div className="min-w-0">
            <div className="flex items-center gap-2.5">
              <h3 id="shield-modal-title" className="text-base font-semibold tracking-tight text-foreground">
                Security Audit
              </h3>
              {verificationData && (
                <span className="text-xs font-mono tabular-nums text-muted-foreground">
                  {verificationData.overall_score}%
                </span>
              )}
            </div>
            <p className="text-xs text-muted-foreground mt-0.5 truncate">
              {verificationData?.account_name || accountName}
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={runSecurityScan}
              disabled={isScanning}
              className="h-8 px-3 rounded-lg border border-border bg-background hover:bg-muted text-xs font-medium text-foreground inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 transition-colors"
            >
              <RefreshCw size={12} className={cn(isScanning && "animate-spin")} />
              <span>{isScanning ? "Checking..." : "Re-check"}</span>
            </button>

            <button
              type="button"
              disabled={isScanning}
              onClick={onClose}
              aria-label="Close modal"
              className="h-8 w-8 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted flex items-center justify-center transition-colors cursor-pointer disabled:opacity-50"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto custom-scrollbar p-6">
          {isScanning && !verificationData ? (
            <div className="py-12 text-center text-xs text-muted-foreground flex flex-col items-center gap-2">
              <RefreshCw size={16} className="animate-spin" />
              <span>Running security checks...</span>
            </div>
          ) : error ? (
            <div className="p-4 rounded-xl border border-destructive/30 bg-destructive/5 text-xs text-destructive flex items-center gap-2.5">
              <AlertTriangle size={15} className="shrink-0" />
              <span>{error}</span>
            </div>
          ) : (
            <div className="border border-border rounded-xl divide-y divide-border bg-background/40 overflow-hidden">
              {(verificationData?.checks || []).map((check) => {
                const isPass = check.status === "pass";
                const isWarn = check.status === "warn";

                return (
                  <div key={check.id} className="px-4 py-3.5 text-xs space-y-1.5">
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-center gap-2.5 min-w-0">
                        {isPass ? (
                          <CheckCircle2 size={14} className="text-emerald-500 shrink-0" />
                        ) : (
                          <AlertTriangle size={14} className={cn("shrink-0", isWarn ? "text-amber-500" : "text-destructive")} />
                        )}
                        <span className="font-medium text-foreground truncate">{check.name}</span>
                      </div>
                      <span className={cn(
                        "text-[11px] font-medium uppercase shrink-0",
                        isPass ? "text-muted-foreground" : isWarn ? "text-amber-600 dark:text-amber-400" : "text-destructive"
                      )}>
                        {check.status}
                      </span>
                    </div>

                    <p className="text-[11px] text-muted-foreground pl-6 leading-relaxed">
                      {check.summary}
                    </p>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </motion.div>
    </div>
  );
}
