# Chrome Web Store Listing — Ele-In: LinkedIn Outreach & Session Sync

> Last Updated: 2026-11-17  
> Distribution Package: `dist/ele-in-chrome-extension-v2.0.0.zip`

---

## 1. Store Listing Details

**Extension Name** [REQUIRED] (Max 75 chars)
```text
Ele-In: LinkedIn Outreach & Session Sync
```

**Short Description** [REQUIRED] (Max 132 chars)
```text
Secure 1-click LinkedIn session sync and automated outreach engine for Ele-in.
```

**Detailed Description** [REQUIRED]
```text
Ele-In: LinkedIn Outreach & Session Sync allows marketing teams and sales professionals to safely connect their LinkedIn account with their Ele-in outreach workspace in a single click.

Eliminate fragile manual cookie exports and complex session management. Ele-in automatically pairs with your verified browser session, performs health checks in the background, and executes automated multi-channel connection campaigns safely and silently.

KEY FEATURES
- 1-Click Session Pairing: Automatically detects your verified active LinkedIn profile without needing password entry or manual cookie copying.
- Real-Time Daily Quota Tracker: Displays your active outreach metrics (invitations sent vs daily limits) directly inside the clean white & emerald popup.
- Humanized Automation: Built with realistic human jitter, natural scrolling, and wake-event monitoring so tasks execute safely without triggering rate limits.
- Multi-Tab & Multi-Profile Safe: Automatically pauses or switches sessions when you change accounts or log out.
- Dedicated Residential Proxy Support: Automatically routes traffic through isolated, sticky proxy configurations to guarantee account safety.
- Self-Healing Session Alerts: Instant visual notifications if your session expires or if a verification checkpoint requires your attention.

HOW IT WORKS
1. Log into your LinkedIn account in Google Chrome or Brave.
2. Click the Ele-In extension icon from your browser toolbar.
3. Click "Connect Account (1-Click)" to pair with your Ele-in workspace dashboard.
4. Your campaigns will now execute outreach sequences automatically according to your workspace schedule.

PRIVACY & SAFETY FIRST
Ele-in never asks for or stores your LinkedIn password. Your session authentication token is encrypted and transmitted directly to your private Ele-in workspace backend. We do not sell data, track browsing activity, or share credentials with third parties.

SUPPORT & FEEDBACK
For assistance or feedback, reach out to our team at support@ele-in.com or visit https://ele-in.com.
```

**Category** [REQUIRED]
```text
Productivity
```

**Single Purpose** [REQUIRED]
```text
Synchronizes LinkedIn session authentication securely with the Ele-in outreach workspace and executes campaign outreach tasks safely.
```

**Primary Language** [REQUIRED]
```text
English
```

---

## 2. Graphics & Promotional Assets

| Asset | Dimensions | Status | Location |
| :--- | :--- | :--- | :--- |
| **Store Icon** | 128×128 PNG | ✅ Ready | `extension/icons/icon-128.png` |
| **Screenshot 1** | 1280×800 PNG | ✅ Ready | `dist/store-screenshot-1.png` |
| **Screenshot 2** | 1280×800 PNG | ✅ Ready | `dist/store-screenshot-2.png` |

---

## 3. Permissions Justification (Review Team Copy-Paste)

> **Important**: Chrome Web Store reviewers strictly evaluate permission justifications. Use these exact descriptions:

| Permission | Type | Justification |
| :--- | :--- | :--- |
| `cookies` | permissions | Required to read the user's active `li_at` session cookie on linkedin.com to authenticate automated outreach requests with their paired Ele-in workspace without storing passwords. |
| `storage` | permissions | Required to persist the user's paired workspace ID, API endpoint configuration, daily outreach counters, and account health state locally on the user's device. |
| `alarms` | permissions | Required to schedule periodic background sync checks and daily quota resets without running persistent, battery-draining background loops. |
| `tabs` | permissions | Required to detect when the user opens or logs into LinkedIn, and to navigate the user to their Ele-in dashboard upon clicking the primary dashboard button. |
| `notifications` | permissions | Required to display critical security alerts if the user's LinkedIn session expires or if a verification checkpoint is detected. |
| `scripting` | permissions | Required to safely inject the communication bridge between the Ele-in web app and the background worker during 1-click workspace pairing. |
| `idle` | permissions | Required to detect when the user's computer unlocks or wakes from sleep to immediately check for queued outreach tasks without wasteful polling. |
| `proxy` | permissions | Required to route extension background API requests through the user's dedicated sticky residential proxy to ensure account protection and IP consistency. |
| `*://*.linkedin.com/*` | host_permissions | Required to access the active session cookie and verify basic identity information from the LinkedIn Voyager API for the logged-in profile. |
| `*://*.ele-in.com/*`<br>`*://localhost/*`<br>`*://127.0.0.1/*` | host_permissions | Required to transmit encrypted session credentials and fetch outreach tasks from the user's self-hosted or cloud-hosted Ele-in backend API. |

---

## 4. Privacy & Data Use Disclosures

**Does the extension collect user data?**
```text
Yes (Authentication information only)
```

| Data Category | Collected? | Transmitted Off-Device? | Purpose | Shared with 3rd Parties? |
| :--- | :--- | :--- | :--- | :--- |
| **Authentication info** | Yes | Yes (to user's own Ele-in workspace) | Core functionality (session pairing) | No |
| **Personally Identifiable Info** | No | No | N/A | No |
| **Financial / Payment Info** | No | No | N/A | No |
| **Web Browsing History** | No | No | N/A | No |
| **User Activity / Analytics** | No | No | N/A | No |

**Data Use Certifications:**
- [x] Data is NOT sold to third parties.
- [x] Data is NOT used for purposes unrelated to the extension's core functionality.
- [x] Data is NOT used for creditworthiness or lending purposes.

**Privacy Policy URL** [REQUIRED]
```text
https://ele-in.com/privacy (or link to PRIVACY.md in your public repository)
```

---

## 5. Developer & Distribution Settings

- **Visibility**: Public
- **Regions**: All regions
- **Publisher Name**: Ele-in
- **Contact Email**: support@ele-in.com
- **Homepage**: https://ele-in.com
