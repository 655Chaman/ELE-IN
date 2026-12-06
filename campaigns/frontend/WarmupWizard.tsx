import React, { useState, useEffect } from 'react';
import { motion, AnimatePresence, useReducedMotion } from 'motion/react';
import { Check, ChevronRight, Settings2, User, Heart, ThumbsUp, Eye, ArrowRight } from 'lucide-react';
import { v4 as uuidv4 } from 'uuid';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

export function WarmupWizard({ onComplete, onCancel }: { onComplete: (nodes: any[]) => void, onCancel: () => void }) {
  const prefersReducedMotion = useReducedMotion();
  const [step, setStep] = useState(1);

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [onCancel]);
  const [config, setConfig] = useState({
    viewProfile: { enabled: true, delay: 0 },
    followProfile: { enabled: true, delay: 1 },
    likePost: { enabled: true, delay: 1, quantity: 2, reactionType: 'Like' },
    endorseSkill: { enabled: true, delay: 1, quantity: 1 }
  });

  const handleNext = () => setStep(s => Math.min(s + 1, 5));
  const handlePrev = () => setStep(s => Math.max(s - 1, 1));

  const generateSequence = () => {
    let currentNodes: any[] = [];
    
    // Build from bottom to top
    if (config.endorseSkill.enabled) {
      currentNodes = [{
        id: uuidv4(),
        type: 'endorse_skill',
        data: { 
          delay_days: config.endorseSkill.delay, 
          delay: config.endorseSkill.delay,
          quantity: config.endorseSkill.quantity,
          fallback: "Endorse however many exist",
          fallback_to_connection_request: true
        },
        children: { "then": currentNodes }
      }];
    }
    
    if (config.likePost.enabled) {
      currentNodes = [{
        id: uuidv4(),
        type: 'like_post',
        data: { 
          delay_days: config.likePost.delay,
          delay: config.likePost.delay,
          quantity: config.likePost.quantity,
          reaction_type: config.likePost.reactionType
        },
        children: { "then": currentNodes }
      }];
    }
    
    if (config.followProfile.enabled) {
      currentNodes = [{
        id: uuidv4(),
        type: 'follow_profile',
        data: { 
          delay_days: config.followProfile.delay,
          delay: config.followProfile.delay
        },
        children: { "then": currentNodes }
      }];
    }
    
    if (config.viewProfile.enabled) {
      currentNodes = [{
        id: uuidv4(),
        type: 'view_profile',
        data: { 
          delay_days: config.viewProfile.delay,
          delay: config.viewProfile.delay
        },
        children: { "then": currentNodes }
      }];
    }

    onComplete(currentNodes);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="warmup-wizard-title"
      className="fixed inset-0 bg-background/85 backdrop-blur-sm z-50 flex items-center justify-center p-4 sm:p-8 overflow-y-auto custom-scrollbar"
    >
      <div className="max-w-2xl w-full bg-card border border-border rounded-xl shadow-2xl overflow-hidden flex flex-col">
        {/* Header */}
        <div className="p-6 border-b border-border/60 bg-muted/10 flex items-center justify-between">
          <div>
            <h2 id="warmup-wizard-title" className="text-xl font-bold text-foreground flex items-center gap-2">
              <span className="bg-primary/15 text-primary px-2 py-0.5 rounded-md text-xs tracking-wider uppercase font-semibold">Wizard</span>
              Guided Warm-up Sequence
            </h2>
            <p className="text-sm text-muted-foreground mt-1">Configure a proven 4-step sequence to warm up your prospects before connecting.</p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="px-3 py-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted transition-colors cursor-pointer text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            Cancel
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 p-6 sm:p-8">
          <AnimatePresence mode="wait">
            {step === 1 && (
              <motion.div key="step1" initial={prefersReducedMotion ? false : { opacity: 0, x: 16 }} animate={{ opacity: 1, x: 0 }} exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, x: -16 }} transition={{ duration: prefersReducedMotion ? 0.01 : 0.16 }}>
                <div className="flex items-center gap-4 mb-6">
                  <div className="w-12 h-12 rounded-md bg-primary/20 text-primary flex items-center justify-center">
                    <Eye size={24} />
                  </div>
                  <div>
                    <h3 className="text-lg font-bold">Step 1: View Profile</h3>
                    <p className="text-sm text-muted-foreground">Creates a 'viewed your profile' notification. Warmed leads have a 40-50% higher connection acceptance rate.</p>
                  </div>
                </div>
                
                <div className="space-y-6 bg-muted/5 p-6 rounded-lg border border-border/50">
                  <label className="flex items-center justify-between cursor-pointer">
                    <span className="text-sm font-medium">Enable this step</span>
                    <input type="checkbox" checked={config.viewProfile.enabled} onChange={e => setConfig(c => ({...c, viewProfile: {...c.viewProfile, enabled: e.target.checked}}))} className="h-4 w-4 accent-primary rounded border-border cursor-pointer" />
                  </label>
                  
                  {config.viewProfile.enabled && (
                    <div>
                      <label className="block text-sm font-medium mb-2">Delay before step (days)</label>
                      <input type="number" min="0" value={config.viewProfile.delay} onChange={e => { const n = Number.parseInt(e.target.value, 10); setConfig(c => ({...c, viewProfile: {...c.viewProfile, delay: Number.isFinite(n) ? Math.max(0, n) : 0}})) }} className="w-full bg-background border border-border/50 rounded-md px-3 py-2 text-sm" />
                      <p className="text-xs text-muted-foreground mt-2">Default is 0 (immediate execution).</p>
                    </div>
                  )}
                </div>
              </motion.div>
            )}

            {step === 2 && (
              <motion.div key="step2" initial={prefersReducedMotion ? false : { opacity: 0, x: 16 }} animate={{ opacity: 1, x: 0 }} exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, x: -16 }} transition={{ duration: prefersReducedMotion ? 0.01 : 0.16 }}>
                <div className="flex items-center gap-4 mb-6">
                  <div className="w-12 h-12 rounded-md bg-primary/20 text-primary flex items-center justify-center">
                    <User size={24} />
                  </div>
                  <div>
                    <h3 className="text-lg font-bold">Step 2: Follow Profile</h3>
                    <p className="text-sm text-muted-foreground">Follow their public profile to trigger a notification and make your posts visible to them.</p>
                  </div>
                </div>
                
                <div className="space-y-6 bg-muted/5 p-6 rounded-lg border border-border/50">
                  <label className="flex items-center justify-between cursor-pointer">
                    <span className="text-sm font-medium">Enable this step</span>
                    <input type="checkbox" checked={config.followProfile.enabled} onChange={e => setConfig(c => ({...c, followProfile: {...c.followProfile, enabled: e.target.checked}}))} className="h-4 w-4 accent-primary rounded border-border cursor-pointer" />
                  </label>
                  
                  {config.followProfile.enabled && (
                    <div>
                      <label className="block text-sm font-medium mb-2">Wait before following (days)</label>
                      <input type="number" min="0" value={config.followProfile.delay} onChange={e => { const n = Number.parseInt(e.target.value, 10); setConfig(c => ({...c, followProfile: {...c.followProfile, delay: Number.isFinite(n) ? Math.max(0, n) : 0}})) }} className="w-full bg-background border border-border/50 rounded-md px-3 py-2 text-sm" />
                      <p className="text-xs text-muted-foreground mt-2">Give it a day after viewing their profile so it looks organic.</p>
                    </div>
                  )}
                </div>
              </motion.div>
            )}

            {step === 3 && (
              <motion.div key="step3" initial={prefersReducedMotion ? false : { opacity: 0, x: 16 }} animate={{ opacity: 1, x: 0 }} exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, x: -16 }} transition={{ duration: prefersReducedMotion ? 0.01 : 0.16 }}>
                <div className="flex items-center gap-4 mb-6">
                  <div className="w-12 h-12 rounded-md bg-primary/20 text-primary flex items-center justify-center">
                    <Heart size={24} />
                  </div>
                  <div>
                    <h3 className="text-lg font-bold">Step 3: React to Post</h3>
                    <p className="text-sm text-muted-foreground">Like their most recent post to establish immediate relevance.</p>
                  </div>
                </div>
                
                <div className="space-y-6 bg-muted/5 p-6 rounded-lg border border-border/50">
                  <label className="flex items-center justify-between cursor-pointer">
                    <span className="text-sm font-medium">Enable this step</span>
                    <input type="checkbox" checked={config.likePost.enabled} onChange={e => setConfig(c => ({...c, likePost: {...c.likePost, enabled: e.target.checked}}))} className="h-4 w-4 accent-primary rounded border-border cursor-pointer" />
                  </label>
                  
                  {config.likePost.enabled && (
                    <div className="grid grid-cols-2 gap-4">
                      <div>
                        <label className="block text-sm font-medium mb-2">Delay (days)</label>
                        <input type="number" min="0" value={config.likePost.delay} onChange={e => { const n = Number.parseInt(e.target.value, 10); setConfig(c => ({...c, likePost: {...c.likePost, delay: Number.isFinite(n) ? Math.max(0, n) : 0}})) }} className="w-full bg-background border border-border/50 rounded-md px-3 py-2 text-sm" />
                      </div>
                      <div>
                        <label className="block text-sm font-medium mb-2">Number of posts</label>
                        <input type="number" min="1" max="5" value={config.likePost.quantity} onChange={e => { const n = Number.parseInt(e.target.value, 10); setConfig(c => ({...c, likePost: {...c.likePost, quantity: Number.isFinite(n) ? Math.min(5, Math.max(1, n)) : 1}})) }} className="w-full bg-background border border-border/50 rounded-md px-3 py-2 text-sm" />
                      </div>
                      <div className="col-span-2">
                        <label className="block text-sm font-medium mb-2">Reaction Type</label>
                        <Select
                          value={config.likePost.reactionType}
                          onValueChange={(val) => setConfig(c => ({...c, likePost: {...c.likePost, reactionType: val}}))}
                        >
                          <SelectTrigger className="w-full bg-background border-border/50 text-sm">
                            <SelectValue placeholder="Select reaction type" />
                          </SelectTrigger>
                          <SelectContent>
                            {["Like", "Insightful", "Celebrate", "Support", "Funny"].map(t => (
                              <SelectItem key={t} value={t}>{t}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    </div>
                  )}
                </div>
              </motion.div>
            )}

            {step === 4 && (
              <motion.div key="step4" initial={prefersReducedMotion ? false : { opacity: 0, x: 16 }} animate={{ opacity: 1, x: 0 }} exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, x: -16 }} transition={{ duration: prefersReducedMotion ? 0.01 : 0.16 }}>
                <div className="flex items-center gap-4 mb-6">
                  <div className="w-12 h-12 rounded-md bg-success/20 text-success flex items-center justify-center">
                    <ThumbsUp size={24} />
                  </div>
                  <div>
                    <h3 className="text-lg font-bold">Step 4: Endorse Skill</h3>
                    <p className="text-sm text-muted-foreground">Endorse one of their top skills. A highly visible, rarely automated action.</p>
                  </div>
                </div>
                
                <div className="space-y-6 bg-muted/5 p-6 rounded-lg border border-border/50">
                  <label className="flex items-center justify-between cursor-pointer">
                    <span className="text-sm font-medium">Enable this step</span>
                    <input type="checkbox" checked={config.endorseSkill.enabled} onChange={e => setConfig(c => ({...c, endorseSkill: {...c.endorseSkill, enabled: e.target.checked}}))} className="h-4 w-4 accent-primary rounded border-border cursor-pointer" />
                  </label>
                  
                  {config.endorseSkill.enabled && (
                    <div className="grid grid-cols-2 gap-4">
                      <div>
                        <label className="block text-sm font-medium mb-2">Delay (days)</label>
                        <input type="number" min="0" value={config.endorseSkill.delay} onChange={e => { const n = Number.parseInt(e.target.value, 10); setConfig(c => ({...c, endorseSkill: {...c.endorseSkill, delay: Number.isFinite(n) ? Math.max(0, n) : 0}})) }} className="w-full bg-background border border-border/50 rounded-md px-3 py-2 text-sm" />
                      </div>
                      <div>
                        <label className="block text-sm font-medium mb-2">Number of skills</label>
                        <input type="number" min="1" max="5" value={config.endorseSkill.quantity} onChange={e => { const n = Number.parseInt(e.target.value, 10); setConfig(c => ({...c, endorseSkill: {...c.endorseSkill, quantity: Number.isFinite(n) ? Math.min(5, Math.max(1, n)) : 1}})) }} className="w-full bg-background border border-border/50 rounded-md px-3 py-2 text-sm" />
                      </div>
                    </div>
                  )}
                </div>
              </motion.div>
            )}

            {step === 5 && (
              <motion.div key="step5" initial={prefersReducedMotion ? false : { opacity: 0, x: 16 }} animate={{ opacity: 1, x: 0 }} exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, x: -16 }} transition={{ duration: prefersReducedMotion ? 0.01 : 0.16 }}>
                <div className="text-center py-8">
                  <div className="w-16 h-16 rounded-full bg-success/20 text-success flex items-center justify-center mx-auto mb-6">
                    <Check size={32} />
                  </div>
                  <h3 className="text-2xl font-bold text-foreground mb-3">You're all set!</h3>
                  <p className="text-sm text-muted-foreground max-w-sm mx-auto mb-8">
                    Your sequence is ready. We will generate the flow based on your configuration. After generation, you can add a Connection Request or direct messages on top.
                  </p>
                  
                  <button type="button" onClick={generateSequence} className="px-8 py-3 bg-primary text-primary-foreground font-bold rounded-lg hover:bg-primary/90 transition-all flex items-center justify-center gap-2 mx-auto cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2">
                    Generate Sequence <ArrowRight size={18} />
                  </button>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* Footer */}
        {step < 5 && (
          <div className="p-6 border-t border-border/50 bg-muted/10 flex items-center justify-between">
            <div className="flex gap-1">
              {[1,2,3,4].map(i => (
                <div key={i} className={`h-2 rounded-full transition-all ${i === step ? 'w-8 bg-primary' : i < step ? 'w-4 bg-primary/40' : 'w-4 bg-border'}`} />
              ))}
            </div>
            
            <div className="flex gap-3">
              <button type="button" disabled={step === 1} onClick={handlePrev} className="px-5 py-2 text-sm font-medium border border-border/50 rounded-lg bg-background hover:bg-muted/50 disabled:opacity-50 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">Back</button>
              <button type="button" onClick={handleNext} className="px-5 py-2 text-sm font-medium rounded-lg bg-foreground text-background hover:bg-foreground/90 flex items-center gap-1 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
                Next <ChevronRight size={16} />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
