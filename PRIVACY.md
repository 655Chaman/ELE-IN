# Privacy Policy for Ele-In Chrome Extension

*Last Updated: November 17, 2026*

Ele-In ("we", "our", or "us") provides the **Ele-In: LinkedIn Outreach & Session Sync** Chrome Extension (the "Extension") to allow users to securely connect their verified LinkedIn account with their self-hosted or cloud-hosted Ele-in outreach workspace.

We respect your privacy and are committed to protecting your personal data in accordance with the Google Chrome Web Store Developer Program Policies.

---

## 1. What Data We Collect & Access

The Extension only accesses the minimum necessary data to perform its single stated purpose:

- **Authentication Cookie (`li_at`)**: The Extension accesses the active `li_at` session cookie from `linkedin.com` strictly to authenticate outreach requests dispatched by your paired Ele-in workspace.
- **LinkedIn Profile Information**: The Extension reads basic public identity details (such as profile name and thumbnail) via the LinkedIn Voyager mini-profile endpoint solely to display the active profile in the extension popup and confirm identity.
- **Local Extension Storage**: The Extension stores your paired workspace ID, API endpoint, daily sent counters, and rate-limit states locally in `chrome.storage.local`.

**We do NOT collect:**
- Passwords or credentials
- Financial, payment, or credit card information
- Browsing history on any site other than LinkedIn
- Health or biometric data
- Personal communications outside of explicit campaign actions configured by the user

---

## 2. How Data Is Stored & Transmitted

- **Direct Workspace Transmission**: When synchronized, your session authentication token is transmitted securely via HTTPS exclusively to your configured Ele-in workspace API endpoint (or your self-hosted backend).
- **Zero Third-Party Analytics**: The Extension contains no third-party tracking scripts, advertising trackers, or telemetry beacons (e.g., no Google Analytics, Mixpanel, or Facebook Pixel).
- **No Data Selling**: We do not sell, rent, monetize, or trade your data or LinkedIn credentials to any third party under any circumstances.

---

## 3. How Data Is Used

Data accessed by the Extension is used exclusively for:
1. Verifying that your LinkedIn session is active and healthy.
2. Synchronizing connection invitations and messages explicitly configured by you within your Ele-in campaigns.
3. Alerting you if your session expires or if a human verification checkpoint is encountered.

---

## 4. User Controls & Data Deletion

- **Unpairing**: You can click **Unpair** in the extension popup at any time to instantly delete all stored workspace tokens and cached data from local storage.
- **Revocation**: Logging out of LinkedIn or clearing your browser cookies immediately invalidates the session token.
- **Uninstalling**: Removing the Extension from Chrome (`chrome://extensions`) immediately purges all local storage and background worker states.

---

## 5. Google Chrome Web Store Limited Use Disclosure

Ele-In's use and transfer to any other app of information received from Google APIs / Chrome Web Store will adhere to the **[Chrome Web Store Developer Program Policies](https://developer.chrome.com/webstore/program_policies)**, including the Limited Use requirements:
- Data is accessed solely to provide and improve the user-facing features of the Extension.
- Data is never transferred to third parties, except as strictly necessary to fulfill the Extension's core features or comply with applicable laws.
- Data is never used or transferred for personalized, targeted, or interest-based advertising.
- Data is never used or transferred to determine creditworthiness or for lending purposes.
- Human review of user data is strictly prohibited, unless we have obtained the user's explicit affirmative consent or as required for security investigation or legal compliance.

---

## 6. Contact Us

If you have questions, privacy inquiries, or requests regarding this Privacy Policy, please contact:
- **Email**: privacy@ele-in.com (or support@ele-in.com)
- **Repository**: https://github.com/krdeeksha/Ele-in
