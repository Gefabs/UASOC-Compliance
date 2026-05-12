# Power Automate — UAS QMS Approval Flow

Implements **section 5** (approval workflow) and the *one Approved version
per Document ID* invariant from **section 6** of the UAS QMS SharePoint
spec.

Only one flow is needed. Build it in
[https://make.powerautomate.com](https://make.powerautomate.com) using the
**Automated cloud flow** template in your tenant default environment.

> Note on version control: Spec section 6 makes it the editor's
> responsibility to manually update the *Version* field and reset
> *Status* to *Draft* when uploading a new version. The library is
> configured with a default `Status = Draft`, so new uploads already
> land in Draft. No second flow is required.

---

## Flow — *UAS QMS · Approval Workflow*

### Trigger

| Setting | Value |
|---|---|
| Connector | **SharePoint** |
| Trigger | *When an item is created or modified* |
| Site Address | `https://<tenant>.sharepoint.com/sites/uas-qms` |
| List Name | `Controlled Documents` |

**Trigger condition** (Settings → Trigger Conditions → +Add):

```
@equals(triggerOutputs()?['body/QmsStatus/Value'], 'Pending Approval')
```

The flow only fires when an editor moves an item into *Pending
Approval* — not on every save.

### Concurrency

Settings → **Concurrency Control → ON, Degree = 1** to serialise
approvals across the library and prevent two simultaneous approvals from
both setting Approved.

### Actions

1. **Get item** (SharePoint) — `ID = triggerOutputs()?['body/ID']`.

2. **Start and wait for an approval** (Approvals connector)
   - Approval type: **Approve / Reject — First to respond**
   - Title: `QMS Approval Required: @{outputs('Get_item')?['body/DocumentID']} v@{outputs('Get_item')?['body/DocVersion']}`
   - Assigned to: `@{outputs('Get_item')?['body/Approver/Email']}`
   - Details (markdown):
     ```
     **Title:**       @{outputs('Get_item')?['body/Title']}
     **Doc ID:**      @{outputs('Get_item')?['body/DocumentID']}
     **Version:**     @{outputs('Get_item')?['body/DocVersion']}
     **Owner:**       @{outputs('Get_item')?['body/QmsOwner/DisplayName']}
     **Type:**        @{outputs('Get_item')?['body/DocumentType/Value']}
     **Department:**  @{outputs('Get_item')?['body/Department/Value']}

     Open the document: @{outputs('Get_item')?['body/{Link}']}
     ```
   - Item link: `@{outputs('Get_item')?['body/{Link}']}`

3. **Condition** — `outputs('Start_and_wait_for_an_approval')?['body/outcome']` is equal to `Approve`

#### Yes branch — Approved

3a. **Send an HTTP request to SharePoint** to find any prior Approved row
    for the same Document ID (enforces *one Approved per Document ID*):

    - Method: `GET`
    - Uri: `_api/web/lists/getbytitle('Controlled Documents')/items?$filter=DocumentID eq '@{outputs('Get_item')?['body/DocumentID']}' and QmsStatus eq 'Approved' and ID ne @{outputs('Get_item')?['body/ID']}&$select=ID`
    - Headers: `Accept: application/json;odata=nometadata`

3b. **Parse JSON** the response:
    ```json
    {
      "type": "object",
      "properties": {
        "value": {
          "type": "array",
          "items": { "type": "object", "properties": { "ID": { "type": "integer" } } }
        }
      }
    }
    ```

3c. **Apply to each** → `body('Parse_JSON')?['value']`
    Inside, **Update item**:
    - Id: `items('Apply_to_each')?['ID']`
    - QmsStatus Value: `Obsolete`

3d. **Update item** on the original trigger row:
    - Id: `outputs('Get_item')?['body/ID']`
    - QmsStatus Value: `Approved`
    - EffectiveDate: `utcNow()` (records approval timestamp per spec §5).

#### No branch — Rejected

3e. **Update item** on the trigger row:
    - Id: `outputs('Get_item')?['body/ID']`
    - QmsStatus Value: `Draft`

---

## Verification

After the flow is built and turned ON:

1. As an Editor, upload a test document with `DocumentID = UAS-QRG-SEC-001`,
   `DocVersion = 1.0`, `DocumentType = Quick Reference Guide`. Status
   defaults to *Draft*.
2. Edit the row → set Status = *Pending Approval* → Save.
3. Approver receives email + Teams Approvals card.
4. Approve → item flips to *Approved*, EffectiveDate set.
5. Upload a new file with same DocumentID, `DocVersion = 1.1`, status
   *Draft*. Approve it. Previous v1.0 row automatically becomes *Obsolete*.
6. Filter the library to *Status = Approved* → exactly one row for
   `UAS-QRG-SEC-001`.

---

## Audit trail (built-in, no custom logic)

- **Microsoft Purview Audit** (`purview.microsoft.com` → Audit) — every
  create/modify/approve/permission-change event.
- **Library version history** — full revision ledger per item.
- **Power Automate run history** — every approval run with timestamp,
  approver, decision, and comments.
