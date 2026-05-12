<#
.SYNOPSIS
  Bulk-migrate existing documents into the UAS QMS library based on a CSV
  manifest. Implements section 10 of the spec.

.PARAMETER SiteUrl
  Full URL of the UAS QMS site, e.g. https://contoso.sharepoint.com/sites/uas-qms

.PARAMETER ManifestPath
  Path to a CSV using the schema in manifest-template.csv.

.PARAMETER LibraryName
  Library name. Default: 'Controlled Documents'.

.EXAMPLE
  .\upload-documents.ps1 `
     -SiteUrl https://forumsekuriteit.sharepoint.com/sites/uas-qms `
     -ManifestPath .\manifest.csv

.NOTES
  - Idempotent at the row level: if a file with the same name already exists
    in the target folder, it is skipped (not overwritten). To replace, use the
    SharePoint UI to check out / upload a new version.
  - LegacyTag is auto-set to Yes if the document title or filename contains
    'RPAS' (case-insensitive), overriding the manifest value to match section 10.
#>

[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $SiteUrl,
    [Parameter(Mandatory)] [string] $ManifestPath,
    [string] $LibraryName = 'Controlled Documents'
)

$ErrorActionPreference = 'Stop'

if (-not (Get-Module -ListAvailable -Name PnP.PowerShell)) {
    throw "PnP.PowerShell is not installed. Run: Install-Module PnP.PowerShell -Scope CurrentUser"
}
Import-Module PnP.PowerShell -ErrorAction Stop

if (-not (Test-Path $ManifestPath)) {
    throw "Manifest not found: $ManifestPath"
}

$rows = Import-Csv -Path $ManifestPath
if (-not $rows -or $rows.Count -eq 0) {
    throw "Manifest is empty: $ManifestPath"
}

Connect-PnPOnline -Url $SiteUrl -Interactive

$summary = @()
foreach ($r in $rows) {
    $line = $r.SourcePath
    Write-Host ""
    Write-Host "→ $line" -ForegroundColor Cyan

    if (-not (Test-Path $r.SourcePath)) {
        Write-Host "  !! Source file missing — skipping." -ForegroundColor Yellow
        $summary += [pscustomobject]@{ Source=$r.SourcePath; Result='SKIPPED (missing source)' }
        continue
    }

    $folderRel = "$LibraryName/$($r.TargetFolder)".TrimEnd('/')
    try {
        Resolve-PnPFolder -SiteRelativePath $folderRel | Out-Null
    } catch {
        Write-Host "  !! Could not ensure target folder '$folderRel': $($_.Exception.Message)" -ForegroundColor Yellow
        $summary += [pscustomobject]@{ Source=$r.SourcePath; Result='FAIL (folder)' }
        continue
    }

    $fileName = Split-Path $r.SourcePath -Leaf
    $existing = Get-PnPFile -Url "$folderRel/$fileName" -ErrorAction SilentlyContinue
    if ($existing) {
        Write-Host "  - File already exists in library, skipping upload." -ForegroundColor DarkGray
    } else {
        Add-PnPFile -Path $r.SourcePath -Folder $folderRel | Out-Null
        Write-Host "  + Uploaded $fileName"
    }

    # Auto-detect legacy RPAS terminology and override LegacyTag accordingly.
    $isLegacy = $false
    if ($r.LegacyTag -match '^(yes|true|1)$') { $isLegacy = $true }
    if (($r.Title -match '\brpas\b') -or ($fileName -match '(?i)\brpas\b') -or ($r.DocumentID -match '(?i)RPAS')) {
        $isLegacy = $true
    }

    # Set metadata via Set-PnPListItem.
    $values = @{
        Title          = $r.Title
        DocumentID     = $r.DocumentID
        DocumentType   = $r.DocumentType
        DocVersion     = $r.DocVersion
        QmsStatus      = $r.QmsStatus
        LegacyTag      = $isLegacy
    }
    if ($r.Department)     { $values.Department     = $r.Department }
    if ($r.EffectiveDate)  { $values.EffectiveDate  = [datetime]$r.EffectiveDate }
    if ($r.ReviewDate)     { $values.ReviewDate     = [datetime]$r.ReviewDate }
    if ($r.ParentDocument) { $values.ParentDocument = $r.ParentDocument }
    if ($r.QmsOwnerUpn)    { $values.QmsOwner       = $r.QmsOwnerUpn }
    if ($r.ApproverUpn)    { $values.Approver       = $r.ApproverUpn }

    # Look up the item we just uploaded by name.
    $item = Get-PnPListItem -List $LibraryName -Query @"
<View Scope='RecursiveAll'>
  <Query>
    <Where>
      <Eq><FieldRef Name='FileLeafRef'/><Value Type='Text'>$fileName</Value></Eq>
    </Where>
  </Query>
  <RowLimit>1</RowLimit>
</View>
"@ | Select-Object -First 1
    if (-not $item) {
        Write-Host "  !! Could not locate uploaded item to tag." -ForegroundColor Yellow
        $summary += [pscustomobject]@{ Source=$r.SourcePath; Result='FAIL (locate)' }
        continue
    }

    Set-PnPListItem -List $LibraryName -Identity $item.Id -Values $values | Out-Null

    # Approved migrations should bypass moderation. SharePoint approval flag is
    # set with _ModerationStatus = 0 (Approved). This avoids forcing your team
    # to re-approve every legacy document.
    if ($r.QmsStatus -eq 'Approved') {
        try {
            Set-PnPListItem -List $LibraryName -Identity $item.Id -Values @{ '_ModerationStatus' = 0 } | Out-Null
            Write-Host "  ✓ Tagged + content-approved"
        } catch {
            Write-Host "  !! Tagged but content-approval flag failed: $($_.Exception.Message)" -ForegroundColor Yellow
        }
    } else {
        Write-Host "  ✓ Tagged (Status=$($r.QmsStatus))"
    }

    $summary += [pscustomobject]@{
        Source     = $r.SourcePath
        Target     = "$folderRel/$fileName"
        DocumentID = $r.DocumentID
        Version    = $r.DocVersion
        Status     = $r.QmsStatus
        Legacy     = $isLegacy
        Result     = 'OK'
    }
}

Write-Host ""
Write-Host "=== Migration summary ===" -ForegroundColor Cyan
$summary | Format-Table -AutoSize
