<#
.SYNOPSIS
  Provisions the UAS QMS on SharePoint Online (Communication Site, library,
  columns, folders, groups, permissions). Idempotent: safe to re-run.

.DESCRIPTION
  Implements sections 1-4, 7, 8 and 9 of the UAS QMS SharePoint spec.
  Sections 5 (Power Automate flow) and 10 (migration) are separate artefacts
  in this folder.

.PARAMETER TenantUrl
  Tenant root URL, e.g. https://contoso.sharepoint.com

.PARAMETER SiteAlias
  URL leaf for the new site. Final URL = {TenantUrl}/sites/{SiteAlias}.
  Default: uas-qms

.PARAMETER OwnerUpn
  UPN of the site owner (a real user in your tenant).

.PARAMETER EditorsGroupSource
  (Optional) UPNs/emails to seed into the "UAS QMS Editors" group (comma list).

.PARAMETER ApproversGroupSource
  (Optional) UPNs/emails to seed into the "UAS QMS Approvers" group (comma list).

.EXAMPLE
  .\provision-site.ps1 `
     -TenantUrl https://forumsekuriteit.sharepoint.com `
     -OwnerUpn  gerhard@forumsekuriteit.co.za

.NOTES
  Prerequisites:
    1. PowerShell 7 (recommended) or Windows PowerShell 5.1.
    2. PnP.PowerShell module:
         Install-Module PnP.PowerShell -Scope CurrentUser
    3. One-time Entra ID app registration for PnP (interactive auth):
         Register-PnPEntraIDAppForInteractiveLogin `
            -ApplicationName "PnP.PowerShell.QMS" `
            -Tenant <your-tenant>.onmicrosoft.com
       Or use device code: Connect-PnPOnline -Url ... -DeviceLogin
    4. Run from an account that is at minimum SharePoint Administrator.
#>

[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $TenantUrl,
    [string] $SiteAlias                = 'uas-qms',
    [Parameter(Mandatory)] [string] $OwnerUpn,
    [string] $EditorsGroupSource       = '',
    [string] $ApproversGroupSource     = ''
)

$ErrorActionPreference = 'Stop'

# --------------------------------------------------------------------- #
# Configuration                                                          #
# --------------------------------------------------------------------- #

$SiteUrl     = "$TenantUrl/sites/$SiteAlias"
$AdminUrl    = $TenantUrl -replace 'sharepoint\.com.*', 'sharepoint.com' `
                          -replace '://', '://' `
                          -replace '\.sharepoint\.com', '-admin.sharepoint.com'
$LibraryName = 'Controlled Documents'
$SiteTitle   = 'UAS QMS'

$DocumentTypeChoices = @('Operations Manual','Quick Reference Guide','Form','Record')
$StatusChoices       = @('Draft','Pending Approval','Approved','Obsolete')
$DepartmentChoices   = @('Safety','Security','Operations')

# Folder tree under the library root.
$Folders = @(
    'Operations Manual',
    'Quick Reference Guides',
    'Quick Reference Guides/Security',
    'Forms & Records',
    'Obsolete'
)

# Column definitions: name, type, choices, required, displayName
$Columns = @(
    @{ Internal='DocumentID';      Display='Document ID';      Type='Text';   Required=$true  },
    @{ Internal='DocumentType';    Display='Document Type';    Type='Choice'; Required=$true; Choices=$DocumentTypeChoices },
    @{ Internal='DocVersion';      Display='Version';          Type='Text';   Required=$true  },
    @{ Internal='QmsStatus';       Display='Status';           Type='Choice'; Required=$true; Choices=$StatusChoices; Default='Draft' },
    @{ Internal='QmsOwner';        Display='Owner';            Type='User';   Required=$false },
    @{ Internal='Approver';        Display='Approver';         Type='User';   Required=$false },
    @{ Internal='EffectiveDate';   Display='Effective Date';   Type='DateTime'; Required=$false },
    @{ Internal='ReviewDate';      Display='Review Date';      Type='DateTime'; Required=$false },
    @{ Internal='Department';      Display='Department';       Type='Choice'; Required=$false; Choices=$DepartmentChoices },
    @{ Internal='ParentDocument';  Display='Parent Document';  Type='Text';   Required=$false },
    @{ Internal='LegacyTag';       Display='Legacy Tag';       Type='Boolean'; Required=$false }
)

# --------------------------------------------------------------------- #
# Helpers                                                                #
# --------------------------------------------------------------------- #

function Write-Section($t) {
    Write-Host ""
    Write-Host ("=== " + $t + " ===") -ForegroundColor Cyan
}

function Ensure-PnPModule {
    if (-not (Get-Module -ListAvailable -Name PnP.PowerShell)) {
        throw "PnP.PowerShell is not installed. Run: Install-Module PnP.PowerShell -Scope CurrentUser"
    }
    Import-Module PnP.PowerShell -ErrorAction Stop
}

function Connect-Admin {
    Write-Section "Connecting to Tenant Admin: $AdminUrl"
    Connect-PnPOnline -Url $AdminUrl -Interactive
}

function Connect-Site {
    Write-Section "Connecting to Site: $SiteUrl"
    Connect-PnPOnline -Url $SiteUrl -Interactive
}

# --------------------------------------------------------------------- #
# 1. Site                                                                #
# --------------------------------------------------------------------- #

Ensure-PnPModule
Connect-Admin

Write-Section "1. Site"
$existing = Get-PnPTenantSite -Url $SiteUrl -ErrorAction SilentlyContinue
if ($existing) {
    Write-Host "Site already exists: $SiteUrl" -ForegroundColor Yellow
} else {
    Write-Host "Creating Communication Site: $SiteUrl"
    New-PnPSite `
        -Type CommunicationSite `
        -Title $SiteTitle `
        -Url $SiteUrl `
        -Owner $OwnerUpn `
        -Description 'Official UAS QMS document control system. Printed copies are uncontrolled.'
}

# --------------------------------------------------------------------- #
# 2. Library                                                             #
# --------------------------------------------------------------------- #

Connect-Site

Write-Section "2. Library: $LibraryName"
$lib = Get-PnPList -Identity $LibraryName -ErrorAction SilentlyContinue
if (-not $lib) {
    New-PnPList -Title $LibraryName -Template DocumentLibrary -OnQuickLaunch:$true | Out-Null
    $lib = Get-PnPList -Identity $LibraryName
}

# Versioning, check-out, content approval, draft visibility (editors only).
Set-PnPList `
    -Identity $LibraryName `
    -EnableVersioning $true `
    -EnableMinorVersions $false `
    -MajorVersions 50 `
    -ForceCheckout $true `
    -EnableModeration $true `
    -DraftVersionVisibility 2  # 0=Reader 1=Author 2=Approver. 2 == "editors only".

Write-Host "  - Versioning enabled (major only, 50 retained)"
Write-Host "  - Check-out REQUIRED"
Write-Host "  - Content approval ENABLED"
Write-Host "  - Draft visibility: Approvers/Editors only"

# --------------------------------------------------------------------- #
# 3. Metadata columns                                                    #
# --------------------------------------------------------------------- #

Write-Section "3. Columns"
foreach ($c in $Columns) {
    $existingField = Get-PnPField -List $LibraryName -Identity $c.Internal -ErrorAction SilentlyContinue
    if ($existingField) {
        Write-Host ("  - {0,-18} (already exists)" -f $c.Internal) -ForegroundColor DarkGray
        continue
    }
    $params = @{
        List        = $LibraryName
        InternalName = $c.Internal
        DisplayName = $c.Display
        Type        = $c.Type
        AddToDefaultView = $true
    }
    if ($c.Required) { $params.Required = $true }
    if ($c.Type -eq 'Choice') { $params.Choices = $c.Choices }
    Add-PnPField @params | Out-Null
    if ($c.Default) {
        Set-PnPField -List $LibraryName -Identity $c.Internal -Values @{ DefaultValue = $c.Default }
    }
    Write-Host ("  + {0,-18} {1} (Required={2})" -f $c.Internal, $c.Type, [bool]$c.Required)
}

# Column display formatting for "Name" column: show "DocID | vVersion" prefix.
Write-Section "3b. Display rule (column formatting)"
$formattingPath = Join-Path $PSScriptRoot 'column-formatting\document-id-display.json'
if (Test-Path $formattingPath) {
    $json = Get-Content $formattingPath -Raw
    Set-PnPField -List $LibraryName -Identity 'FileLeafRef' -Values @{ CustomFormatter = $json }
    Write-Host "  Applied display rule to Name column from $formattingPath"
} else {
    Write-Host "  (skipped: $formattingPath not found)" -ForegroundColor Yellow
}

# --------------------------------------------------------------------- #
# 4. Folder structure                                                    #
# --------------------------------------------------------------------- #

Write-Section "4. Folders"
foreach ($f in $Folders) {
    $serverRel = "$LibraryName/$f"
    $exists = Get-PnPFolder -Url $serverRel -ErrorAction SilentlyContinue
    if ($exists) {
        Write-Host "  - $f (exists)" -ForegroundColor DarkGray
    } else {
        Add-PnPFolder -Name (Split-Path $f -Leaf) -Folder ("$LibraryName/" + (Split-Path $f -Parent)).TrimEnd('/') | Out-Null
        Write-Host "  + $f"
    }
}

# --------------------------------------------------------------------- #
# 7. Permissions                                                         #
# --------------------------------------------------------------------- #

Write-Section "7. Groups & permissions"

# Default Communication Site groups already exist (Owners/Members/Visitors).
# We add three QMS-specific groups for clarity and audit traceability.
$qmsGroups = @(
    @{ Name='UAS QMS Readers';   Permission='Read'        },
    @{ Name='UAS QMS Editors';   Permission='Contribute'  },
    @{ Name='UAS QMS Approvers'; Permission='Edit'        }
)

foreach ($g in $qmsGroups) {
    $exists = Get-PnPGroup -Identity $g.Name -ErrorAction SilentlyContinue
    if (-not $exists) {
        New-PnPGroup -Title $g.Name -Description ("QMS role: " + $g.Permission) | Out-Null
        Write-Host "  + Group: $($g.Name) ($($g.Permission))"
    } else {
        Write-Host "  - Group: $($g.Name) (exists)" -ForegroundColor DarkGray
    }
    Set-PnPGroupPermissions -Identity $g.Name -AddRole $g.Permission -ErrorAction SilentlyContinue | Out-Null
}

# Seed members if caller supplied them.
function Add-Seed($groupName, $csv) {
    if (-not $csv) { return }
    foreach ($u in ($csv -split ',')) {
        $u = $u.Trim(); if (-not $u) { continue }
        try {
            Add-PnPGroupMember -LoginName $u -Group $groupName -ErrorAction Stop
            Write-Host "    -> added $u to $groupName"
        } catch {
            Write-Host "    !! could not add $u to ${groupName}: $($_.Exception.Message)" -ForegroundColor Yellow
        }
    }
}
Add-Seed 'UAS QMS Editors'   $EditorsGroupSource
Add-Seed 'UAS QMS Approvers' $ApproversGroupSource

# Lock down the Obsolete folder: break inheritance, keep Owners + Approvers only.
Write-Section "7b. Restrict 'Obsolete' folder"
$obsoleteUrl = "$LibraryName/Obsolete"
$folder      = Get-PnPFolder -Url $obsoleteUrl -ErrorAction Stop
$folderItem  = Get-PnPProperty -ClientObject $folder -Property ListItemAllFields
Set-PnPListItemPermission -List $LibraryName -Identity $folderItem.Id -InheritPermissions:$false
Set-PnPListItemPermission -List $LibraryName -Identity $folderItem.Id -ClearExisting
Set-PnPListItemPermission -List $LibraryName -Identity $folderItem.Id `
    -User "$SiteTitle Owners"      -AddRole 'Full Control' -ErrorAction SilentlyContinue
Set-PnPListItemPermission -List $LibraryName -Identity $folderItem.Id `
    -Group 'UAS QMS Approvers'     -AddRole 'Edit'         -ErrorAction SilentlyContinue
Set-PnPListItemPermission -List $LibraryName -Identity $folderItem.Id `
    -Group 'UAS QMS Readers'       -AddRole 'Read'         -ErrorAction SilentlyContinue
Write-Host "  Obsolete folder restricted (Owners + Approvers edit; Readers read)"

# --------------------------------------------------------------------- #
# 8. System policy banner                                                #
# --------------------------------------------------------------------- #

Write-Section "8. Home page policy banner"
$policyText = "The SharePoint system is the official UAS QMS. All documents are controlled electronically. Printed copies are uncontrolled."
try {
    $page = Get-PnPPage -Identity 'Home' -ErrorAction Stop
    Add-PnPPageTextPart -Page 'Home' -Text "<p><strong>QMS Control Statement</strong><br/>$policyText</p>" -Section 1 -Column 1
    Set-PnPPage -Identity 'Home' -Publish
    Write-Host "  Banner added to Home page."
} catch {
    Write-Host "  Could not auto-add banner to Home: $($_.Exception.Message)" -ForegroundColor Yellow
    Write-Host "  Manual: Site Pages > Home > Edit > Text web part > paste:" -ForegroundColor Yellow
    Write-Host "  '$policyText'" -ForegroundColor Yellow
}

# --------------------------------------------------------------------- #
# Default view (sections 3, 6, 9)                                        #
# --------------------------------------------------------------------- #

Write-Section "Default view fields"
$viewFields = @('DocIcon','LinkFilename','DocumentID','DocVersion','QmsStatus','DocumentType','Department','QmsOwner','Approver','EffectiveDate','ReviewDate','LegacyTag','Modified')
try {
    Set-PnPView -List $LibraryName -Identity 'All Documents' -Fields $viewFields -ErrorAction Stop
    Write-Host "  'All Documents' view updated."
} catch {
    Write-Host "  Could not update default view automatically: $($_.Exception.Message)" -ForegroundColor Yellow
}

Write-Section "Done"
Write-Host "Site:    $SiteUrl"
Write-Host "Library: $SiteUrl/$LibraryName"
Write-Host ""
Write-Host "Next steps:"
Write-Host "  1. Build the approval flow (qms-sharepoint/flows/approval-flow.md)."
Write-Host "  2. Migrate documents (qms-sharepoint/migration/upload-documents.ps1)."
Write-Host "  3. Add your real Approvers/Editors via SharePoint > Settings > Site permissions."
