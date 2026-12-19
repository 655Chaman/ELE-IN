import type { EINode, EIEdge } from "./eiTypes"


export const TEMPLATE_TAGS = ["all", "blue-ocean", "cold-outreach", "recruiting", "agency", "partnerships", "re-engagement", "thought-leadership", "custom"]
export const TEMPLATE_TAG_LABELS: Record<string, string> = {
  all: "All",
  "blue-ocean": "Recommended",
  "cold-outreach": "Cold Outreach",
  recruiting: "Recruiting",
  agency: "Agency",
  partnerships: "Partnerships",
  "re-engagement": "Re-engagement",
  "thought-leadership": "Warm-Up",
  custom: "Your Templates",
}

export interface StickyNote {
  title: string
  body: string
  why: string
}

export interface EITemplate {
  id: string
  name: string
  description: string
  connectionRate: number
  replyRate: number
  uses: number
  difficulty: "beginner" | "intermediate" | "advanced"
  tags: string[]
  bestFor?: string
  nodes: EINode[]
  edges: EIEdge[]
  stickyNotes?: Record<string, StickyNote>
}

export const HR_TEMPLATES: EITemplate[] = [
  {
    "id": "get_customers",
    "name": "Simple LinkedIn Outreach",
    "description": "Send a friendly connection request, followed by two short follow-up messages.",
    "connectionRate": 48,
    "replyRate": 24,
    "uses": 2480,
    "difficulty": "beginner",
    "tags": [
      "cold-outreach",
      "agency"
    ],
    "nodes": [
      {
        "id": "gc_1",
        "type": "connection_request",
        "position": { "x": 250, "y": 100 },
        "data": {
          "note_strategy": "Fixed note",
          "note": "Hi {{first_name | fallback: there}}, came across your work at {{company | fallback: your company}} and would love to connect.",
          "delay": 0,
          "delayUnit": "days",
          "withdraw_enabled": true,
          "withdraw_days": 14
        }
      },
      {
        "id": "gc_2",
        "type": "send_message",
        "position": { "x": 250, "y": 300 },
        "data": {
          "body": "Thanks for connecting, {{first_name | fallback: there}}!\n\nI noticed what you're building at {{company | fallback: your company}}. Quick question — how are you currently handling outbound LinkedIn outreach for your team?\n\nHappy to share a short overview of what's been working well for similar teams if you're open to it.",
          "delay": 1,
          "delayUnit": "days"
        }
      },
      {
        "id": "gc_3",
        "type": "send_message",
        "position": { "x": 250, "y": 500 },
        "data": {
          "body": "Just bumping this up, {{first_name | fallback: there}} — totally understand if now isn't the right time.\n\nIf it's ever helpful to compare notes, feel free to reply anytime.",
          "delay": 3,
          "delayUnit": "days"
        }
      },
      {
        "id": "gc_nf",
        "type": "sequence_end",
        "position": { "x": 450, "y": 300 },
        "data": { "delay": 0, "delayUnit": "days", "label": "End if Not Accepted" }
      }
    ],
    "edges": [
      { "id": "e_gc_1_2", "source": "gc_1", "target": "gc_2", "sourceHandle": "Accepted" },
      { "id": "e_gc_1_nf", "source": "gc_1", "target": "gc_nf", "sourceHandle": "Not Accepted Yet" },
      { "id": "e_gc_2_3", "source": "gc_2", "target": "gc_3", "sourceHandle": "then" }
    ]
  },
  {
    "id": "hire_people",
    "name": "Recruiting & Hiring Outreach",
    "description": "Reach out to candidates with a warm connection request and a low-pressure chat invite.",
    "connectionRate": 62,
    "replyRate": 32,
    "uses": 1420,
    "difficulty": "beginner",
    "tags": [
      "recruiting"
    ],
    "nodes": [
      {
        "id": "hp_1",
        "type": "connection_request",
        "position": { "x": 250, "y": 100 },
        "data": {
          "note_strategy": "Fixed note",
          "note": "Hi {{first_name | fallback: there}}, really impressed by your work at {{company | fallback: your company}}. Would love to connect!",
          "delay": 0,
          "delayUnit": "days",
          "withdraw_enabled": true,
          "withdraw_days": 14
        }
      },
      {
        "id": "hp_2",
        "type": "send_message",
        "position": { "x": 250, "y": 300 },
        "data": {
          "body": "Thanks for connecting, {{first_name | fallback: there}}.\n\nWe're hiring for a key role on our team and your experience at {{company | fallback: your company}} stood out right away.\n\nWould you be open to a quick 10-minute chat next week? No pressure at all.",
          "delay": 1,
          "delayUnit": "days"
        }
      },
      {
        "id": "hp_3",
        "type": "send_message",
        "position": { "x": 250, "y": 500 },
        "data": {
          "body": "Totally understand if you're happy where you are at {{company | fallback: your company}}, {{first_name | fallback: there}}.\n\nGlad to stay connected either way — wishing you all the best!",
          "delay": 3,
          "delayUnit": "days"
        }
      },
      {
        "id": "hp_nf",
        "type": "sequence_end",
        "position": { "x": 450, "y": 300 },
        "data": { "delay": 0, "delayUnit": "days", "label": "End if Not Accepted" }
      }
    ],
    "edges": [
      { "id": "e_hp_1_2", "source": "hp_1", "target": "hp_2", "sourceHandle": "Accepted" },
      { "id": "e_hp_1_nf", "source": "hp_1", "target": "hp_nf", "sourceHandle": "Not Accepted Yet" },
      { "id": "e_hp_2_3", "source": "hp_2", "target": "hp_3", "sourceHandle": "then" }
    ]
  },
  {
    "id": "get_intros",
    "name": "Partnerships & Networking",
    "description": "Start peer conversations with founders and partners without a hard sales pitch.",
    "connectionRate": 44,
    "replyRate": 21,
    "uses": 980,
    "difficulty": "beginner",
    "tags": [
      "partnerships"
    ],
    "nodes": [
      {
        "id": "gi_1",
        "type": "connection_request",
        "position": { "x": 250, "y": 100 },
        "data": {
          "note_strategy": "Fixed note",
          "note": "Hi {{first_name | fallback: there}}, following what you're doing at {{company | fallback: your company}} and would love to connect.",
          "delay": 0,
          "delayUnit": "days",
          "withdraw_enabled": true,
          "withdraw_days": 14
        }
      },
      {
        "id": "gi_2",
        "type": "send_message",
        "position": { "x": 250, "y": 300 },
        "data": {
          "body": "Thanks for connecting, {{first_name | fallback: there}}.\n\nWe're exploring a few partnerships in your space and thought there might be good overlap with {{company | fallback: your company}}.\n\nWould you be open to a quick 10-minute chat next week to swap notes?",
          "delay": 1,
          "delayUnit": "days"
        }
      },
      {
        "id": "gi_3",
        "type": "send_message",
        "position": { "x": 250, "y": 500 },
        "data": {
          "body": "Quick follow-up, {{first_name | fallback: there}} — no worries if your week is packed.\n\nIf someone else on your team handles partnerships, I'd appreciate a quick pointer. Thanks!",
          "delay": 3,
          "delayUnit": "days"
        }
      },
      {
        "id": "gi_nf",
        "type": "sequence_end",
        "position": { "x": 450, "y": 300 },
        "data": { "delay": 0, "delayUnit": "days", "label": "End if Not Accepted" }
      }
    ],
    "edges": [
      { "id": "e_gi_1_2", "source": "gi_1", "target": "gi_2", "sourceHandle": "Accepted" },
      { "id": "e_gi_1_nf", "source": "gi_1", "target": "gi_nf", "sourceHandle": "Not Accepted Yet" },
      { "id": "e_gi_2_3", "source": "gi_2", "target": "gi_3", "sourceHandle": "then" }
    ]
  },
  {
    "id": "social_warmer_inbound",
    "name": "Warm Up, Then Connect",
    "description": "View their profile, like a recent post, then send a connection request and a short follow-up message.",
    "connectionRate": 68,
    "replyRate": 31,
    "uses": 3420,
    "difficulty": "beginner",
    "tags": ["blue-ocean", "cold-outreach", "thought-leadership"],
    "nodes": [
      {
        "id": "sw_1",
        "type": "view_profile",
        "position": { "x": 250, "y": 100 },
        "data": { "delay": 0, "delayUnit": "days", "label": "View Profile" }
      },
      {
        "id": "sw_2",
        "type": "like_post",
        "position": { "x": 250, "y": 250 },
        "data": { "delay": 1, "delayUnit": "days", "label": "Like Recent Post" }
      },
      {
        "id": "sw_3",
        "type": "connection_request",
        "position": { "x": 250, "y": 400 },
        "data": {
          "delay": 2,
          "delayUnit": "days",
          "label": "Send Connection Request",
          "note_strategy": "No note",
          "note": "",
          "withdraw_enabled": true,
          "withdraw_days": 14
        }
      },
      {
        "id": "sw_4",
        "type": "send_message",
        "position": { "x": 250, "y": 580 },
        "data": {
          "delay": 1,
          "delayUnit": "days",
          "label": "Send Message",
          "body": "Great to connect, {{first_name | fallback: there}}!\n\nReally enjoyed your recent post on LinkedIn. Looking forward to keeping in touch and following your updates."
        }
      },
      {
        "id": "sw_end",
        "type": "sequence_end",
        "position": { "x": 450, "y": 580 },
        "data": { "delay": 0, "delayUnit": "days", "label": "End if Not Accepted" }
      }
    ],
    "edges": [
      { "id": "e_sw_1_2", "source": "sw_1", "target": "sw_2", "sourceHandle": "then" },
      { "id": "e_sw_2_3", "source": "sw_2", "target": "sw_3", "sourceHandle": "then" },
      { "id": "e_sw_3_4", "source": "sw_3", "target": "sw_4", "sourceHandle": "Accepted" },
      { "id": "e_sw_3_end", "source": "sw_3", "target": "sw_end", "sourceHandle": "Not Accepted Yet" }
    ]
  },
  {
    "id": "omnichannel_waterfall",
    "name": "LinkedIn + Email Follow-Up",
    "description": "Connect on LinkedIn first. If they accept, send a message; if not after 5 days, find their work email and follow up there.",
    "connectionRate": 48,
    "replyRate": 38,
    "uses": 4810,
    "difficulty": "intermediate",
    "tags": ["blue-ocean", "cold-outreach", "agency", "re-engagement"],
    "nodes": [
      {
        "id": "ow_1",
        "type": "connection_request",
        "position": { "x": 250, "y": 100 },
        "data": {
          "delay": 0,
          "delayUnit": "days",
          "label": "Send Connection Request",
          "note_strategy": "Fixed note",
          "note": "Hi {{first_name | fallback: there}}, came across your work at {{company | fallback: your company}} and would love to connect.",
          "withdraw_enabled": true,
          "withdraw_days": 14
        }
      },
      {
        "id": "ow_2",
        "type": "send_message",
        "position": { "x": 120, "y": 320 },
        "data": {
          "delay": 1,
          "delayUnit": "days",
          "label": "Send Message",
          "body": "Thanks for connecting, {{first_name | fallback: there}}!\n\nCurious how your team at {{company | fallback: your company}} is approaching outbound outreach this quarter. Happy to share a few quick ideas if helpful."
        }
      },
      {
        "id": "ow_3",
        "type": "find_email",
        "position": { "x": 380, "y": 320 },
        "data": {
          "delay": 5,
          "delayUnit": "days",
          "label": "Find Work Email"
        }
      },
      {
        "id": "ow_4",
        "type": "send_email",
        "position": { "x": 380, "y": 520 },
        "data": {
          "delay": 1,
          "delayUnit": "days",
          "label": "Send Email",
          "subject": "Quick question for {{company | fallback: your team}}",
          "subject_template": "Quick question for {{company | fallback: your team}}",
          "body": "Hi {{first_name | fallback: there}},\n\nI sent a quick connection request on LinkedIn earlier this week, and wanted to follow up here in case email is easier.\n\nWould you be open to a brief 5-minute chat next week?",
          "body_template": "Hi {{first_name | fallback: there}},\n\nI sent a quick connection request on LinkedIn earlier this week, and wanted to follow up here in case email is easier.\n\nWould you be open to a brief 5-minute chat next week?"
        }
      },
      {
        "id": "ow_not_found",
        "type": "sequence_end",
        "position": { "x": 580, "y": 520 },
        "data": { "delay": 0, "delayUnit": "days", "label": "No Email Found" }
      }
    ],
    "edges": [
      { "id": "e_ow_1_2", "source": "ow_1", "target": "ow_2", "sourceHandle": "Accepted" },
      { "id": "e_ow_1_3", "source": "ow_1", "target": "ow_3", "sourceHandle": "Not Accepted Yet" },
      { "id": "e_ow_3_4", "source": "ow_3", "target": "ow_4", "sourceHandle": "Found" },
      { "id": "e_ow_3_nf", "source": "ow_3", "target": "ow_not_found", "sourceHandle": "Not found" }
    ]
  },
  {
    "id": "bayesian_account_nurture",
    "name": "Qualify Leads Before Reaching Out",
    "description": "Score each contact for fit first, send a connection request, and follow up on LinkedIn or email.",
    "connectionRate": 58,
    "replyRate": 29,
    "uses": 2150,
    "difficulty": "advanced",
    "tags": ["blue-ocean", "cold-outreach", "partnerships"],
    "nodes": [
      {
        "id": "bn_1",
        "type": "icp_score_gate",
        "position": { "x": 250, "y": 100 },
        "data": {
          "delay": 0,
          "delayUnit": "days",
          "label": "Check Lead Fit",
          "score_threshold": 70
        }
      },
      {
        "id": "bn_2",
        "type": "connection_request",
        "position": { "x": 150, "y": 280 },
        "data": {
          "delay": 1,
          "delayUnit": "days",
          "label": "Send Connection Request",
          "note_strategy": "No note",
          "note": "",
          "withdraw_enabled": true,
          "withdraw_days": 14
        }
      },
      {
        "id": "bn_3",
        "type": "send_message",
        "position": { "x": 50, "y": 480 },
        "data": {
          "delay": 1,
          "delayUnit": "days",
          "label": "Send Message",
          "body": "Thanks for connecting, {{first_name | fallback: there}}!\n\nLooks like {{company | fallback: your company}} is a great match for what we're working on. Would you be open to a quick 5-minute chat this week?"
        }
      },
      {
        "id": "bn_4",
        "type": "find_email",
        "position": { "x": 260, "y": 480 },
        "data": {
          "delay": 4,
          "delayUnit": "days",
          "label": "Find Work Email"
        }
      },
      {
        "id": "bn_5",
        "type": "send_email",
        "position": { "x": 260, "y": 660 },
        "data": {
          "delay": 1,
          "delayUnit": "days",
          "label": "Send Email",
          "subject": "Quick note for {{company | fallback: your team}}",
          "subject_template": "Quick note for {{company | fallback: your team}}",
          "body": "Hi {{first_name | fallback: there}},\n\nI reached out on LinkedIn earlier this week and wanted to drop a quick email here as well.\n\nDo you have 5 minutes for a quick intro call this week?",
          "body_template": "Hi {{first_name | fallback: there}},\n\nI reached out on LinkedIn earlier this week and wanted to drop a quick email here as well.\n\nDo you have 5 minutes for a quick intro call this week?"
        }
      },
      {
        "id": "bn_1_end",
        "type": "sequence_end",
        "position": { "x": 450, "y": 280 },
        "data": {
          "delay": 0,
          "delayUnit": "days",
          "label": "Skip Low Fit",
          "exit_reason": "bad_fit"
        }
      },
      {
        "id": "bn_4_nf",
        "type": "sequence_end",
        "position": { "x": 450, "y": 660 },
        "data": { "delay": 0, "delayUnit": "days", "label": "No Email Found" }
      }
    ],
    "edges": [
      { "id": "e_bn_1_2", "source": "bn_1", "target": "bn_2", "sourceHandle": "Strong fit (>75)" },
      { "id": "e_bn_1_end", "source": "bn_1", "target": "bn_1_end", "sourceHandle": "Weak fit (<75)" },
      { "id": "e_bn_2_3", "source": "bn_2", "target": "bn_3", "sourceHandle": "Accepted" },
      { "id": "e_bn_2_4", "source": "bn_2", "target": "bn_4", "sourceHandle": "Not Accepted Yet" },
      { "id": "e_bn_4_5", "source": "bn_4", "target": "bn_5", "sourceHandle": "Found" },
      { "id": "e_bn_4_nf", "source": "bn_4", "target": "bn_4_nf", "sourceHandle": "Not found" }
    ]
  },
  {
    "id": "inbound_ghostwriter_omnichannel",
    "name": "Comment, Connect & Follow Up",
    "description": "Comment on their latest post, send a blank connection request, and follow up on LinkedIn or email.",
    "connectionRate": 74,
    "replyRate": 44,
    "uses": 5120,
    "difficulty": "advanced",
    "tags": ["blue-ocean", "cold-outreach", "thought-leadership"],
    "nodes": [
      {
        "id": "ig_1",
        "type": "comment_on_post",
        "position": { "x": 250, "y": 100 },
        "data": {
          "delay": 0,
          "delayUnit": "days",
          "label": "Comment on Post",
          "comment_mode": "AI-generated comment"
        }
      },
      {
        "id": "ig_2",
        "type": "connection_request",
        "position": { "x": 250, "y": 260 },
        "data": {
          "delay": 1,
          "delayUnit": "days",
          "label": "Send Connection Request",
          "note_strategy": "No note",
          "note": "",
          "withdraw_enabled": true,
          "withdraw_days": 14
        }
      },
      {
        "id": "ig_3",
        "type": "send_message",
        "position": { "x": 120, "y": 440 },
        "data": {
          "delay": 1,
          "delayUnit": "days",
          "label": "Send Message",
          "body": "Great connecting with you, {{first_name | fallback: there}}!\n\nReally enjoyed your recent post on LinkedIn. Looking forward to staying in touch."
        }
      },
      {
        "id": "ig_4",
        "type": "find_email",
        "position": { "x": 380, "y": 440 },
        "data": {
          "delay": 5,
          "delayUnit": "days",
          "label": "Find Work Email"
        }
      },
      {
        "id": "ig_5",
        "type": "send_email",
        "position": { "x": 380, "y": 620 },
        "data": {
          "delay": 1,
          "delayUnit": "days",
          "label": "Send Email",
          "subject": "Following up from LinkedIn ({{first_name | fallback: there}})",
          "subject_template": "Following up from LinkedIn ({{first_name | fallback: there}})",
          "body": "Hi {{first_name | fallback: there}},\n\nI left a comment on your recent LinkedIn post and sent a connection request.\n\nReaching out here in case email is easier — would love to connect for a quick 5-minute chat next week.",
          "body_template": "Hi {{first_name | fallback: there}},\n\nI left a comment on your recent LinkedIn post and sent a connection request.\n\nReaching out here in case email is easier — would love to connect for a quick 5-minute chat next week."
        }
      },
      {
        "id": "ig_nf",
        "type": "sequence_end",
        "position": { "x": 580, "y": 620 },
        "data": { "delay": 0, "delayUnit": "days", "label": "No Email Found" }
      }
    ],
    "edges": [
      { "id": "e_ig_1_2", "source": "ig_1", "target": "ig_2", "sourceHandle": "then" },
      { "id": "e_ig_2_3", "source": "ig_2", "target": "ig_3", "sourceHandle": "Accepted" },
      { "id": "e_ig_2_4", "source": "ig_2", "target": "ig_4", "sourceHandle": "Not Accepted Yet" },
      { "id": "e_ig_4_5", "source": "ig_4", "target": "ig_5", "sourceHandle": "Found" },
      { "id": "e_ig_4_nf", "source": "ig_4", "target": "ig_nf", "sourceHandle": "Not found" }
    ]
  }
];
