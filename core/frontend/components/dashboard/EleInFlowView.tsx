import { useState } from 'react'
import { Link } from 'react-router-dom'
import { Send, ArrowRight, Puzzle, Upload } from 'lucide-react'
import { MotionVideoFrame, MOTION_REELS, type MotionReelId } from '@/components/MotionShowcasePlayer'

const FLOW_REEL_MAP: Record<string, MotionReelId> = {
  accounts: 'orbital',
  leads: 'sanitizer',
  campaigns: 'sequence',
}

const FLOW_STEPS = [
  {
    id: 'accounts',
    stepNumber: 1,
    title: 'Connect Accounts',
    subtitle: 'Sync your LinkedIn profile via Chrome Extension.',
    description: 'Install the Ele-in Chrome Extension and connect your active LinkedIn session in one click. Outreach runs locally from your own browser IP with smart daily caps and human-paced delays, with zero proxy setup required.',
    icon: Puzzle,
    color: 'hsl(var(--primary))',
    textColor: 'text-primary',
    link: '/elein/accounts',
    actionText: 'Connect LinkedIn',
    stats: { label: 'Execution Mode', value: 'Chrome Extension' }
  },
  {
    id: 'leads',
    stepNumber: 2,
    title: 'Import Leads',
    subtitle: 'Feed your workspace with high-intent prospects.',
    description: 'Upload a CSV lead list or import prospects directly into your workspace. Ele-in automatically deduplicates contacts, validates LinkedIn URLs, and scopes every record to your active workspace.',
    icon: Upload,
    color: 'hsl(var(--primary))',
    textColor: 'text-primary',
    link: '/elein/leads',
    actionText: 'Import Leads',
    stats: { label: 'Deduplication', value: 'Automatic' }
  },
  {
    id: 'campaigns',
    stepNumber: 3,
    title: 'Launch Campaigns',
    subtitle: 'Build sequences and automate outreach safely.',
    description: 'Design multi-touch LinkedIn sequences, configure human-like timing windows, and personalize every touchpoint with AI. Monitor replies and booked meetings from one unified inbox.',
    icon: Send,
    color: 'hsl(var(--primary))',
    textColor: 'text-primary',
    link: '/elein/campaigns',
    actionText: 'Create Campaign',
    stats: { label: 'AI Personalization', value: 'Enabled' }
  }
]

export function EleInFlowView() {
  const [activeStepIndex, setActiveStepIndex] = useState(0)
  const stepData = FLOW_STEPS[activeStepIndex]

  return (
    <div className="flex flex-col items-center justify-center min-h-[calc(100vh-8rem)] py-6 lg:py-10 w-full">
      <div className="flex flex-col items-center max-w-6xl mx-auto w-full px-4 space-y-8">
        
        {/* Header Section */}
        <div className="text-center space-y-3.5">
          <h2 className="text-3xl md:text-5xl font-light tracking-tight text-foreground">
            Orchestrate your <span className="font-semibold text-foreground">outreach</span>
          </h2>
          
          <p className="text-muted-foreground text-sm md:text-base max-w-2xl mx-auto leading-relaxed">
            Follow three quick steps to connect your browser extension, import leads, and launch safe LinkedIn outreach.
          </p>

          {/* Step Selector Pills */}
          <div className="inline-flex flex-wrap items-center justify-center gap-1.5 p-1 bg-muted/60 rounded-xl border border-border mt-2">
            {FLOW_STEPS.map((step, idx) => (
              <button
                type="button"
                key={step.id}
                onClick={() => setActiveStepIndex(idx)}
                aria-pressed={activeStepIndex === idx}
                className={`min-h-[34px] px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer flex items-center gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 ${
                  activeStepIndex === idx
                    ? 'bg-card text-foreground shadow-2xs border border-border'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <span className="w-4 h-4 rounded-full bg-primary/10 text-primary flex items-center justify-center text-[11px] tabular-nums font-bold">
                  {idx + 1}
                </span>
                <span>{step.title}</span>
              </button>
            ))}
          </div>
        </div>

        {/* Interactive Flow Section */}
        <div className="flex flex-col lg:flex-row items-center justify-center gap-8 lg:gap-10 w-full mt-4 px-4 md:px-10">
          
          {/* Left Visualizer — Live Motion Preview per Step */}
          <div className="flex-1 max-w-lg w-full flex flex-col justify-center">
            <MotionVideoFrame
              reel={
                MOTION_REELS.find((r) => r.id === (FLOW_REEL_MAP[stepData.id] ?? 'sequence')) ??
                MOTION_REELS[0]
              }
            />
          </div>

          {/* Center Connector Indicator */}
          <div className="hidden lg:flex flex-col items-center justify-center">
            <div className="w-10 h-10 rounded-full border border-border bg-card flex items-center justify-center shadow-xs">
              <span className="text-xs tabular-nums font-bold text-primary">0{stepData.stepNumber}</span>
            </div>
          </div>

          {/* Right Content Card */}
          <div className="flex-1 max-w-md w-full aspect-[4/3] lg:aspect-square flex flex-col justify-center">
            <div className="w-full h-full bg-card border border-border text-card-foreground rounded-xl overflow-hidden flex flex-col shadow-xs">
              <div className="flex flex-col h-full">
                <div className="space-y-4 pt-7 px-7">
                  <div className="flex justify-between items-center text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                    <div className="w-10 h-10 rounded-xl bg-primary/10 border border-primary/20 flex items-center justify-center">
                      <stepData.icon className="w-5 h-5 text-primary" />
                    </div>
                    <span>STEP 0{stepData.stepNumber}</span>
                  </div>
                  
                  <div className="space-y-1.5">
                    <h3 className="text-2xl font-semibold tracking-tight text-foreground">{stepData.title}</h3>
                    <p className="text-foreground/85 font-medium text-sm">{stepData.subtitle}</p>
                  </div>
                </div>
                
                <div className="px-7 pb-5 pt-3 text-muted-foreground leading-relaxed text-xs md:text-[13px] flex-1">
                  {stepData.description}
                </div>

                <div className="mt-auto border-t border-border bg-muted/20">
                  <div className="px-7 py-4 flex justify-between items-center gap-3">
                    <div className="flex flex-col min-w-0">
                      <span className="text-[11px] text-muted-foreground uppercase tracking-wider mb-0.5">{stepData.stats.label}</span>
                      <span className={`font-semibold text-xs md:text-sm truncate ${stepData.textColor}`}>
                        {stepData.stats.value}
                      </span>
                    </div>
                    <Link
                      to={stepData.link}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 transition-colors text-xs font-semibold shadow-xs shrink-0"
                    >
                      <span>{stepData.actionText}</span>
                      <ArrowRight className="w-3.5 h-3.5" />
                    </Link>
                  </div>
                </div>
              </div>
            </div>
          </div>

        </div>
      </div>
    </div>
  )
}
