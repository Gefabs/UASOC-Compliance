# UAS QMS — SharePoint Document Control Build Pack

**Scope of this migration.** Only the **document control function** moves
to SharePoint. Flights, personnel, fleet, SMS, audits, and any other
non-document-control modules in the Node app remain **outside this
migration** and continue to run on the existing system unchanged.

**System of record.** SharePoint is the system of record for
**controlled documents only**. It is not the system of record for any
other module.

Run **once** in your tenant. Everything is idempotent — re-running won't
break or duplicate state.

```
qms-sharepoint/
├── README.md                          ← you are here
├── provision-site.ps1                 ← site + library + columns + folders + permissions
├── column-formatting/
│   └── document-id-display.json       ← "UAS-QRG-SEC-001 | v2.0" display rule (spec §9)
├── flows/
│   └── approval-flow.md               ← Power Automate approval workflow (spec §5)
└── migration/
    ├── manifest-template.csv          ← bulk-migration CSV schema
    └── upload-documents.ps1           ← bulk-uploader using the manifest
```

---

## 0. Prerequisites

| Item | Detail |
|---|---|
| Tenant | Microsoft 365 with SharePoint Online + Power Automate licenses for editors and approvers (any plan that includes the Approvals connector — Premium not required). |
| Account | SharePoint Administrator (or Global Admin) for `provision-site.ps1`. Standard user for `upload-documents.ps1`. |
| PowerShell | PowerShell 7+ recommended. Windows PowerShell 5.1 works. |
| Module | `Install-Module PnP.PowerShell -Scope CurrentUser` |
| Entra app | One-time: `Register-PnPEntraIDAppForInteractiveLogin -ApplicationName "PnP.PowerShell.QMS" -Tenant <tenant>.onmicrosoft.com`. Approve consent in the browser. |

---

## 1. Provision the site

```powershell
cd qms-sharepoint
./provision-site.ps1 `
  -TenantUrl https://forumsekuriteit.sharepoint.com `
  -OwnerUpn  gerhard@forumsekuriteit.co.za `
  -EditorsGroupSource  "ops@forumsekuriteit.co.za,quality@forumsekuriteit.co.za" `
  -ApproversGroupSource "quality@forumsekuriteit.co.za,am@forumsekuriteit.co.za"
```

This single script creates:

| Spec section | What the script does |
|---|---|
| **1. Site** | Communication Site `https://<tenant>.sharepoint.com/sites/uas-qms` titled **UAS QMS**. |
| **2. Library** | `Controlled Documents` with major-only versioning, **Require Check-Out**, **Content Approval**, draft visibility = *Approvers/Editors only*. |
| **3. Columns** | DocumentID, DocumentType, DocVersion, QmsStatus, QmsOwner, Approver, EffectiveDate, ReviewDate, Department, ParentDocument, LegacyTag. Required where spec calls for it. |
| **4. Folders** | Operations Manual, Quick Reference Guides → Security, Forms & Records, Obsolete. |
| **7. Permissions** | Groups: *UAS QMS Readers* (Read), *Editors* (Contribute), *Approvers* (Edit). Obsolete folder breaks inheritance and is restricted to Owners + Approvers. |
| **8. Policy** | Banner added to Home page. |
| **9. Display rule** | `DocumentID | vVersion` rendered under the file name via column formatting. No other visual artefacts are introduced. |

---

## 2. Build the approval workflow

Open `flows/approval-flow.md` and build the single flow described there in
[https://make.powerautomate.com](https://make.powerautomate.com):

**UAS QMS · Approval Workflow** — sends approvals and demotes any prior
Approved row for the same Document ID when a new one is approved
(enforces *one Approved per Document ID*).

Uses only standard connectors (SharePoint + Approvals), so no Premium
license is required.

Version control per spec §6 ("manually update Version field; reset Status
to Draft on new versions") is editor responsibility, backed by the
library's default `Status = Draft`. No additional flow needed.

---

## 3. Migrate existing documents

1. Copy `migration/manifest-template.csv` to a working copy (e.g.
   `migration/manifest-2026-05.csv`).
2. Fill in one row per document. The script will:
   - Skip rows whose `SourcePath` doesn't exist.
   - Auto-set `LegacyTag = Yes` if the title, filename, or DocumentID
     contains `RPAS` (case-insensitive), per spec section 10.
   - Apply content-approval to rows marked `QmsStatus = Approved` so you
     don't have to re-approve historical documents.
3. Run:

   ```powershell
   cd qms-sharepoint
   ./migration/upload-documents.ps1 `
     -SiteUrl      https://forumsekuriteit.sharepoint.com/sites/uas-qms `
     -ManifestPath ./migration/manifest-2026-05.csv
   ```

A migration summary is printed at the end. Save it for your audit file.

---

## 4. Permissions cheatsheet

| Role | SharePoint Group | Library permission | Can approve? | Can see drafts? |
|---|---|---|---|---|
| Read-only staff | `UAS QMS Readers` (or *UAS QMS Visitors*) | Read | No | No |
| Safety / Management editors | `UAS QMS Editors` | Contribute | No | Yes |
| Designated approvers | `UAS QMS Approvers` | Edit | **Yes** | Yes |
| QMS administrators | `UAS QMS Owners` (auto-created) | Full Control | Yes | Yes |
| Anyone outside these groups | — | None | No | No |

Add real users via **Site contents → Settings (gear) → Site permissions →
Advanced permissions settings → respective group**, or pass them on the
command line at provisioning time.

---

## 5. Audit trail

You are using SharePoint's built-in audit, not a custom table:

- **Microsoft Purview Audit** (`https://purview.microsoft.com` →
  Audit → Search). Captures: create, modify, check-in/out, approval,
  permission changes, downloads, deletes.
- **Library version history** (Files → ⋯ → Version history) on every
  item — gives you the complete change ledger per document.
- **Power Automate run history** — every Approval flow run is retained
  with timestamps, approver, decision, and comments. Export to CSV for
  audit packs.

---

## 6. Success criteria — verification checklist

After the provisioning + flow build, verify each of the spec's success
criteria:

- [ ] **No localhost dependency** — confirmed by `provision-site.ps1`
      creating everything on tenant.sharepoint.com.
- [ ] **Approval workflow enforced** — upload a test doc, set Status =
      *Pending Approval*, approver receives email/Teams card.
- [ ] **Only one Approved version per Document ID** — approve v1.0, then
      upload + approve v1.1. Library view filtered to *Status = Approved*
      shows exactly one row.
- [ ] **Approved documents locked** — *Require Check Out* on the
      library means an Approved file cannot be edited unless a user
      explicitly checks it out, which itself is auditable.
- [ ] **Audit-ready** — Purview Audit search returns events for every
      upload, approval, modification, and permission change.
- [ ] **Banner displayed** — Home page shows the QMS Control Statement
      (`provision-site.ps1` adds this; if your tenant blocks page edits
      via script, paste manually).
- [ ] **Document display rule** — Library view shows
      `UAS-QRG-SEC-001 | v2.0` directly under each file name.

---

## 7. After cutover — Node app keeps running for other modules

**Only document control moves to SharePoint.** Flights, personnel, fleet,
SMS, audits, and the existing audit log remain on the Node app. Do not
stop the Node server.

Once the SharePoint library is live and migration is verified:

1. Take a final snapshot backup of `database.sqlite` and the `uploads/`
   folder so historical document content is preserved.
2. Treat the Node app's *Documents* / *Master Register* / *SOP Register*
   pages as **read-only historical reference** going forward. New
   document control work happens in SharePoint. (Optional: add a note to
   those pages pointing users at the SharePoint URL — that is a 1-line
   view edit and is left for a separate, deliberate change.)
3. All other Node modules continue to operate as before.
