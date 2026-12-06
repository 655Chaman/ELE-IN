import React, { useState, useRef, useEffect, useId } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { cn } from '@/lib/utils';

interface ComboboxProps {
  value?: string;
  options: string[];
  placeholder: string;
  onSelect: (val: string) => void;
  disabled?: boolean;
  clearOnSelect?: boolean;
}

export function Combobox({
  value,
  options,
  placeholder,
  onSelect,
  disabled,
  clearOnSelect = true,
}: ComboboxProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [inputValue, setInputValue] = useState(value || "");
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const listboxId = useId();

  useEffect(() => {
    if (value !== undefined) {
      setInputValue(value);
    }
  }, [value]);

  const filteredOptions = options.filter(o =>
    o.toLowerCase().includes(inputValue.toLowerCase())
  );

  useEffect(() => {
    setHighlightedIndex(0);
  }, [inputValue, isOpen]);

  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener("mousedown", handleOutsideClick);
    return () => document.removeEventListener("mousedown", handleOutsideClick);
  }, []);

  const handleSelect = (val: string) => {
    onSelect(val);
    if (clearOnSelect) {
      setInputValue("");
    } else {
      setInputValue(val);
    }
    setIsOpen(false);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!isOpen) {
        setIsOpen(true);
        return;
      }
      if (filteredOptions.length > 0) {
        setHighlightedIndex(prev => (prev + 1) % filteredOptions.length);
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!isOpen) {
        setIsOpen(true);
        return;
      }
      if (filteredOptions.length > 0) {
        setHighlightedIndex(prev => (prev - 1 + filteredOptions.length) % filteredOptions.length);
      }
    } else if (e.key === 'Home' && isOpen && filteredOptions.length > 0) {
      e.preventDefault();
      setHighlightedIndex(0);
    } else if (e.key === 'End' && isOpen && filteredOptions.length > 0) {
      e.preventDefault();
      setHighlightedIndex(filteredOptions.length - 1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (isOpen && filteredOptions.length > 0 && filteredOptions[highlightedIndex]) {
        handleSelect(filteredOptions[highlightedIndex]);
      } else if (inputValue.trim()) {
        handleSelect(inputValue.trim());
      }
    } else if (e.key === 'Escape') {
      setIsOpen(false);
    }
  };

  return (
    <div className="relative w-full min-w-[200px]" ref={containerRef}>
      <div className="relative">
        <input
          type="text"
          role="combobox"
          aria-expanded={isOpen}
          aria-controls={listboxId}
          aria-autocomplete="list"
          value={inputValue}
          onChange={(e) => {
            setInputValue(e.target.value);
            setIsOpen(true);
            if (!clearOnSelect) {
              onSelect(e.target.value);
            }
          }}
          onFocus={() => setIsOpen(true)}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          disabled={disabled}
          className="w-full min-h-[38px] bg-background border border-input hover:border-border rounded-xl pl-3.5 pr-10 py-2 text-sm text-foreground focus-visible:outline-none focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-ring/40 transition-all disabled:opacity-50 placeholder:text-muted-foreground"
        />
        <button
          type="button"
          tabIndex={-1}
          aria-label="Toggle options"
          onClick={() => !disabled && setIsOpen(!isOpen)}
          disabled={disabled}
          className="absolute right-0 top-0 h-full px-3 flex items-center justify-center text-muted-foreground hover:text-foreground transition-colors cursor-pointer disabled:pointer-events-none"
        >
          <ChevronDown size={16} className={cn("transition-transform duration-150", isOpen && "rotate-180")} />
        </button>
      </div>

      {isOpen && (
        <div
          id={listboxId}
          role="listbox"
          className="absolute top-full left-0 mt-1.5 w-full min-w-[250px] max-h-64 overflow-y-auto custom-scrollbar bg-popover border border-border text-popover-foreground rounded-xl shadow-xl z-50 p-1.5"
        >
          {filteredOptions.length > 0 ? (
            filteredOptions.map((opt, idx) => {
              const isSelected = !clearOnSelect && opt === value;
              const isHighlighted = idx === highlightedIndex;
              return (
                <button
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  key={opt}
                  onMouseEnter={() => setHighlightedIndex(idx)}
                  onClick={() => handleSelect(opt)}
                  className={cn(
                    "w-full flex items-center justify-between gap-2 text-left px-3 py-2 min-h-[36px] rounded-lg text-sm transition-colors cursor-pointer whitespace-nowrap",
                    isHighlighted ? "bg-muted text-foreground" : "text-popover-foreground",
                    isSelected && "bg-primary/10 text-primary font-medium"
                  )}
                >
                  <span className="truncate">{opt}</span>
                  {isSelected && <Check size={14} className="shrink-0 text-primary" />}
                </button>
              );
            })
          ) : (
            <div className="px-3 py-2.5 text-sm text-muted-foreground">
              Press Enter to add &quot;{inputValue}&quot;
            </div>
          )}
        </div>
      )}
    </div>
  );
}
