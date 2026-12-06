import { UploadCloud, Lock, Info } from "lucide-react"
import { toast } from "sonner"
import { friendlyToast } from "../FriendlyError"
import { useRef, useState } from "react"
import { fetchWithAuth, fetcher } from "@/lib/apiClient"
import { isPaidWorkspaceTier } from "@/lib/tierUtils"
import { usePaywall } from "@/contexts/PaywallContext"
import { cn } from "@/lib/utils"
import useSWR from "swr"

const MAX_FILE_SIZE = 10 * 1024 * 1024 // 10MB to match backend limit in assets.py
const MIN_FILE_SIZE = 64 // 64 bytes to match backend minimum magic byte limit

function isValidPdf(file: File): boolean {
  const hasPdfExtension = file.name.toLowerCase().endsWith(".pdf")
  const hasValidMime = file.type === "application/pdf" || file.type === ""
  return hasPdfExtension && hasValidMime
}

export function UploadPdfModal({ mutateAssets }: { mutateAssets: () => void }) {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [isUploading, setIsUploading] = useState(false)
  const [isDragging, setIsDragging] = useState(false)
  const { openPaywall } = usePaywall()

  const { data: billingData } = useSWR<{ tier?: string }>('/api/elein/workspaces/billing', fetcher)
  const tier = billingData?.tier || 'FREE'
  const isPro = isPaidWorkspaceTier(tier)
  const maxAssets = isPro ? (tier.toUpperCase() === 'ENTERPRISE' ? 100 : 25) : 3

  const { data: assets } = useSWR<any[]>('/api/assets/knowledge/assets', fetcher)
  const currentCount = Array.isArray(assets) ? assets.length : 0
  const isCapped = !isPro && currentCount >= maxAssets

  const handleZoneClick = () => {
    if (isUploading) return
    if (isCapped) {
      openPaywall({ featureName: "Knowledge Base Storage" })
      toast.info(`Free plan limit reached (${currentCount}/${maxAssets} documents). Upgrade to Growth Pro to upload up to 25 documents.`)
      return
    }
    fileInputRef.current?.click()
  }

  const uploadFile = async (file: File) => {
    if (isCapped) {
      openPaywall({ featureName: "Knowledge Base Storage" })
      toast.info(`Free plan limit reached (${currentCount}/${maxAssets} documents). Upgrade to Growth Pro to upload up to 25 documents.`)
      return
    }

    if (!isValidPdf(file)) {
      toast.error("Please upload a valid PDF file.")
      return
    }

    if (file.size < MIN_FILE_SIZE) {
      toast.error("Uploaded PDF file is empty or corrupt (minimum 64 bytes required).")
      return
    }

    if (file.size > MAX_FILE_SIZE) {
      toast.error("File exceeds 10MB limit. Please choose a smaller PDF.")
      return
    }

    setIsUploading(true)
    
    try {
      const formData = new FormData()
      formData.append("file", file)
      
      const res = await fetchWithAuth("/api/assets/knowledge/upload/pdf", {
        method: "POST",
        body: formData
      })
      if (!res.ok) {
        if (res.status === 403) {
          openPaywall({ featureName: "Knowledge Base Storage" })
          toast.info("Free plan document limit reached. Upgrade to Growth Pro for up to 25 documents.")
          return
        }
        if (res.status === 413) {
          toast.error("File exceeds 10MB limit. Please choose a smaller PDF.")
          return
        }
        throw new Error(await res.text())
      }
      toast.success("Document uploading! Processing in background...")
      mutateAssets()
    } catch (e: any) {
      friendlyToast('Failed to upload document. Please try again.', e)
    } finally {
      setIsUploading(false)
      if (fileInputRef.current) fileInputRef.current.value = ""
    }
  }

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    if (!isValidPdf(file)) {
      toast.error("Please upload a valid PDF file.")
      if (fileInputRef.current) fileInputRef.current.value = ""
      return
    }
    if (file.size < MIN_FILE_SIZE) {
      toast.error("Uploaded PDF file is empty or corrupt (minimum 64 bytes required).")
      if (fileInputRef.current) fileInputRef.current.value = ""
      return
    }
    if (file.size > MAX_FILE_SIZE) {
      toast.error("File exceeds 10MB limit. Please choose a smaller PDF.")
      if (fileInputRef.current) fileInputRef.current.value = ""
      return
    }
    uploadFile(file)
  }

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault()
    setIsDragging(false)
    if (isUploading) return
    const file = e.dataTransfer.files?.[0]
    if (!file) return
    if (!isValidPdf(file)) {
      toast.error("Please upload a valid PDF file.")
      return
    }
    if (file.size < MIN_FILE_SIZE) {
      toast.error("Uploaded PDF file is empty or corrupt (minimum 64 bytes required).")
      return
    }
    if (file.size > MAX_FILE_SIZE) {
      toast.error("File exceeds 10MB limit. Please choose a smaller PDF.")
      return
    }
    uploadFile(file)
  }

  return (
    <>
      <div
        role="button"
        tabIndex={isUploading ? -1 : 0}
        onClick={handleZoneClick}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            handleZoneClick()
          }
        }}
        onDragOver={(e) => { e.preventDefault(); setIsDragging(true) }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={handleDrop}
        aria-label={isCapped ? "Upgrade to Upload Docs" : "Upload a Document"}
        className={cn(
          "relative border border-border/50 bg-card/40 hover:bg-card/70 hover:border-border/80 transition-all rounded-xl p-5 flex flex-col justify-between min-h-[200px] cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring group",
          isDragging && "border-foreground/30 bg-muted/30 ring-1 ring-foreground/10",
          isUploading && "opacity-50 cursor-not-allowed"
        )}
      >
        <div>
          <div className="w-8 h-8 rounded-lg bg-muted/60 border border-border/40 flex items-center justify-center text-foreground/80 mb-3">
            {isCapped ? <Lock size={15} className="text-amber-500" /> : <UploadCloud size={15} className={isUploading ? 'motion-safe:animate-pulse' : ''} />}
          </div>
          <h3 className="font-medium text-sm text-foreground">
            {isUploading ? "Uploading..." : isCapped ? "Upload Document" : "Upload Document"}
          </h3>
          <p className="text-xs text-muted-foreground mt-1 mb-3 leading-relaxed">
            {isCapped
              ? `Plan limit reached (${currentCount}/${maxAssets} docs)`
              : "Upload pitch decks or case studies so AI can cite real customer ROI in emails."}
          </p>
        </div>

        <div
          aria-hidden="true"
          className={cn(
            "w-full py-1.5 rounded-lg text-xs font-medium transition-colors flex items-center justify-center gap-1.5 border select-none",
            isCapped
              ? "border-border/60 bg-muted/40 text-muted-foreground group-hover:bg-muted/60"
              : "border-border/70 bg-background/60 group-hover:bg-muted/60 text-foreground"
          )}
        >
          {isUploading ? (
            <span>Uploading...</span>
          ) : isCapped ? (
            <>
              <Lock size={12} className="text-amber-500" />
              <span>Quota Reached</span>
            </>
          ) : (
            <>
              <UploadCloud size={13} className="text-muted-foreground" />
              <span>Choose PDF</span>
            </>
          )}
        </div>
      </div>

      <input ref={fileInputRef} type="file" accept=".pdf,application/pdf" className="hidden" onChange={handleFileUpload} />
    </>
  )
}
