import React, { useState, useEffect, useRef, useId } from "react";
import { Building2, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";

interface CompanyAutocompleteProps {
  value: string;
  onChange: (value: string) => void;
}

export function CompanyAutocomplete({ value, onChange }: CompanyAutocompleteProps) {
  const [query, setQuery] = useState(value);
  const [results, setResults] = useState<any[]>([]);
  const [isOpen, setIsOpen] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const listboxId = useId();

  useEffect(() => {
    setQuery(value);
  }, [value]);

  useEffect(() => {
    setHighlightedIndex(0);
  }, [results]);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  useEffect(() => {
    if (!query || query.length < 2) {
      setResults([]);
      return;
    }

    if (query === value) return;

    const timer = setTimeout(async () => {
      setIsLoading(true);
      try {
        const res = await fetch(`https://autocomplete.clearbit.com/v1/companies/suggest?query=${encodeURIComponent(query)}`);
        if (!res.ok) throw new Error('Autocomplete unavailable');
        const data = await res.json();
        setResults(data);
        setIsOpen(true);
      } catch (e) {
        setResults([]);
        console.error("Clearbit API error", e);
      } finally {
        setIsLoading(false);
      }
    }, 300);

    return () => clearTimeout(timer);
  }, [query, value]);

  const handleSelect = (company: any) => {
    onChange(company.name);
    setQuery(company.name);
    setIsOpen(false);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!isOpen || results.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setHighlightedIndex((prev) => (prev + 1) % results.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setHighlightedIndex((prev) => (prev - 1 + results.length) % results.length);
    } else if (e.key === "Enter" && results[highlightedIndex]) {
      e.preventDefault();
      handleSelect(results[highlightedIndex]);
    } else if (e.key === "Escape") {
      setIsOpen(false);
    }
  };

  return (
    <div className="relative" ref={dropdownRef}>
      <div className="relative">
        <Building2 size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none" />
        <input
          type="text"
          role="combobox"
          aria-expanded={isOpen && results.length > 0}
          aria-controls={listboxId}
          aria-autocomplete="list"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            onChange(e.target.value);
            setIsOpen(true);
          }}
          onFocus={() => { if (results.length > 0) setIsOpen(true); }}
          onKeyDown={handleKeyDown}
          placeholder="e.g. Stripe, Microsoft..."
          className="flex h-10 w-full rounded-xl border border-input bg-background px-3 py-2 pl-9 pr-9 text-sm text-foreground ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:border-primary disabled:cursor-not-allowed disabled:opacity-50 transition-colors hover:border-border"
        />
        {isLoading && (
          <Loader2 size={14} className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground animate-spin" />
        )}
      </div>

      {isOpen && results.length > 0 && (
        <div
          id={listboxId}
          role="listbox"
          className="absolute z-50 w-full mt-1.5 bg-popover text-popover-foreground border border-border rounded-xl shadow-xl overflow-hidden max-h-60 overflow-y-auto custom-scrollbar"
        >
          <div className="p-1 space-y-0.5">
            {results.map((company, idx) => (
              <button
                key={idx}
                type="button"
                role="option"
                aria-selected={idx === highlightedIndex}
                onMouseEnter={() => setHighlightedIndex(idx)}
                onClick={() => handleSelect(company)}
                className={cn(
                  "w-full flex items-center gap-3 px-3 py-2 min-h-[38px] text-sm text-left rounded-lg transition-colors cursor-pointer",
                  idx === highlightedIndex ? "bg-muted text-foreground" : "hover:bg-muted/70"
                )}
              >
                {company.logo ? (
                  <img src={company.logo} alt={company.name} className="w-6 h-6 rounded object-contain bg-white shrink-0 border border-border/40" />
                ) : (
                  <div className="w-6 h-6 rounded bg-muted flex items-center justify-center shrink-0">
                    <Building2 size={12} className="text-muted-foreground" />
                  </div>
                )}
                <div className="min-w-0">
                  <div className="font-medium truncate">{company.name}</div>
                  <div className="text-xs text-muted-foreground truncate">{company.domain}</div>
                </div>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
