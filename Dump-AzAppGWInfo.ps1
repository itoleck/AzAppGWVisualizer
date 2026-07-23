<#
.SYNOPSIS
    Exports an Azure Application Gateway (and its associated Web Application
    Firewall) plus every resource connected to it into a single hierarchical
    JSON file that the AzWAFVisualizer Flask app can render.

.DESCRIPTION
    Dump-AzAppGWInfo takes an Azure Application Gateway - supplied as an object
    from Get-AzApplicationGateway, by name + resource group, or picked
    interactively - and walks its entire configuration, then emits a nested,
    request-flow hierarchy (not flat arrays) so the visualizer draws the
    parent -> child connections in this order:

        Application Gateway / WAF  (SKU, tier, capacity, HTTP2, FIPS, states,
                                    instance count)
        |- frontendIPConfigurations
        |    |- Public  -> public IP  -> (NIC -> ipConfiguration)
        |    |- Private -> subnet     -> (NIC -> ipConfiguration)
        |- gatewayIPConfigurations -> subnet
        |- firewallPolicy (WAF)
        |- sslCertificates
        |- httpListeners
        |    |- (frontendPort)
        |    |- sslCertificate (reference)
        |    |- rules
        |         |- rewriteRuleSet
        |         |- backendSettings
        |         |- backendAddressPool
        |              |- targets (IP / FQDN backends, live health)
        |              |- networkInterface -> ipConfiguration (VM backends)
        |- probes (health probes)
        |- additionalResources (anything not reached by the flow above)

    Every resource keeps its full details and its Azure Resource Manager (ARM)
    id. Each resource is defined once, at its primary place in the hierarchy;
    later uses are emitted as id references so the graph stays a clean tree
    with cross-reference edges. Resources living outside the gateway (public
    IPs, subnets, WAF policies, backend NICs) are resolved with Get-AzResource
    and nested where they belong.

    Live backend health is fetched from the applicationGateways/backendhealth
    ARM endpoint (async POST that returns 202 + a Location header, polled
    until the result is ready). Each backend (a VM's network interface or an
    IP / FQDN target) then carries its probe result as "health" /
    "healthProbeLog"; the visualizer renders any backend whose health is not
    "Healthy" as a red error node.

.PARAMETER ApplicationGateway
    An Application Gateway object as returned by Get-AzApplicationGateway.
    Accepts pipeline input.

.PARAMETER Name
    Name of the Application Gateway to export (used with -ResourceGroupName).

.PARAMETER ResourceGroupName
    Resource group that contains the Application Gateway named by -Name.

.PARAMETER OutputPath
    File or folder to write the JSON to. When a folder (or omitted) the file is
    written as "<gateway-name>-appgw.json" inside it. Defaults to the "data"
    folder next to this script so the visualizer picks it up as a sample.

.PARAMETER SkipConnectedResources
    Do not resolve / embed external resources (public IPs, subnets, WAF
    policies, NICs). They are still shown as id-only reference nodes.

.PARAMETER Force
    Overwrite the output file if it already exists.

.PARAMETER PassThru
    Also emit the exported object onto the pipeline.

.EXAMPLE
    Get-AzApplicationGateway -Name myAppGw -ResourceGroupName rg | Dump-AzAppGWInfo

.EXAMPLE
    Dump-AzAppGWInfo -Name myAppGw -ResourceGroupName rg -OutputPath .\data

.EXAMPLE
    Dump-AzAppGWInfo   # lists gateways in the current subscription and prompts

.NOTES
    Requires the Az.Network and Az.Resources modules and an authenticated
    session (Connect-AzAccount).

    Dot-source this file to load the function:  . .\Dump-AzAppGWInfo.ps1
#>
function Dump-AzAppGWInfo {
    [CmdletBinding(DefaultParameterSetName = 'Interactive')]
    param(
        [Parameter(Mandatory, ParameterSetName = 'ByObject', ValueFromPipeline, Position = 0)]
        [ValidateNotNull()]
        [psobject] $ApplicationGateway,

        [Parameter(Mandatory, ParameterSetName = 'ByName')]
        [string] $Name,

        [Parameter(Mandatory, ParameterSetName = 'ByName')]
        [string] $ResourceGroupName,

        [Parameter()]
        [string] $OutputPath,

        [Parameter()]
        [switch] $SkipConnectedResources,

        [Parameter()]
        [switch] $Force,

        [Parameter()]
        [switch] $PassThru
    )

    begin {
        # =================================================================
        #  low-level helpers
        # =================================================================

        function Assert-AzReady {
            foreach ($cmd in 'Get-AzApplicationGateway', 'Get-AzResource', 'Get-AzContext') {
                if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
                    throw "Required command '$cmd' not found. Install the Az modules: Install-Module Az.Network, Az.Resources"
                }
            }
            if (-not (Get-AzContext -ErrorAction SilentlyContinue)) {
                throw "No Azure context found. Run Connect-AzAccount first."
            }
        }

        # Round-trip through JSON to get a plain, method-free property tree.
        function ConvertTo-PlainObject {
            param($InputObject)
            if ($null -eq $InputObject) { return $null }
            return $InputObject | ConvertTo-Json -Depth 100 | ConvertFrom-Json
        }

        function Get-PropValue {
            param($Object, [string]$NameLike)
            if ($null -eq $Object -or -not $Object.PSObject) { return $null }
            $p = $Object.PSObject.Properties | Where-Object { $_.Name -ieq $NameLike } | Select-Object -First 1
            if ($p) { return $p.Value }
            return $null
        }

        # Return the ARM id of a reference (a { id } object or a bare string).
        function Get-RefId {
            param($Ref)
            if ($null -eq $Ref) { return $null }
            if ($Ref -is [string]) { if ($Ref.Trim()) { return $Ref } else { return $null } }
            $id = Get-PropValue $Ref 'id'
            if ($id) { return $id }
            return $null
        }

        function Test-HasId {
            param($Object)
            if ($null -eq $Object -or $Object -is [string] -or $Object -is [ValueType]) { return $false }
            if (-not $Object.PSObject) { return $false }
            return [bool]($Object.PSObject.Properties | Where-Object { $_.Name -ieq 'id' })
        }

        # Recursively clean a value; arrays of id-bearing objects are promoted
        # into clean { id, name, properties } sub-resources.
        function ConvertTo-CleanValue {
            param($Value)
            if ($null -eq $Value) { return $null }
            if ($Value -is [string] -or $Value -is [ValueType]) { return $Value }
            if ($Value -is [System.Collections.IEnumerable] -and -not ($Value -is [System.Collections.IDictionary])) {
                $list = @($Value)
                if ($list.Count -gt 0 -and (Test-HasId $list[0])) {
                    return @($list | ForEach-Object { ConvertTo-CleanResource $_ })
                }
                return $list
            }
            return $Value
        }

        function ConvertTo-CleanResource {
            param($Object)
            if ($null -eq $Object) { return $null }
            $id = Get-PropValue $Object 'id'
            $name = Get-PropValue $Object 'name'
            if (-not $name -and $id) { $name = ($id.TrimEnd('/') -split '/')[-1] }
            $out = [ordered]@{}
            if ($id) { $out['id'] = $id }
            if ($name) { $out['name'] = $name }
            $props = [ordered]@{}
            foreach ($p in $Object.PSObject.Properties) {
                if ($p.Name -ieq 'id' -or $p.Name -ieq 'name' -or $p.Name -ieq 'etag') { continue }
                $props[$p.Name] = ConvertTo-CleanValue $p.Value
            }
            if ($props.Count -gt 0) { $out['properties'] = [pscustomobject]$props }
            return [pscustomobject]$out
        }

        # Copy every property except id/name/etag/<skip> into an ordered map.
        function Copy-Props {
            param($Object, [string[]]$Skip)
            $props = [ordered]@{}
            foreach ($p in $Object.PSObject.Properties) {
                $n = $p.Name
                if ($n -ieq 'id' -or $n -ieq 'name' -or $n -ieq 'etag') { continue }
                if ($Skip -and ($Skip -icontains $n)) { continue }
                $props[$n] = ConvertTo-CleanValue $p.Value
            }
            return $props
        }

        # =================================================================
        #  emit bookkeeping ($Ctx = @{ ById; Emitted; FetchCache; Skip })
        # =================================================================

        # First time an id is seen -> $true (emit full). Afterwards -> $false.
        function Enter-Emit {
            param($Ctx, [string]$Id)
            if (-not $Id) { return $false }
            $k = $Id.ToLowerInvariant()
            if ($Ctx.Emitted.Contains($k)) { return $false }
            [void]$Ctx.Emitted.Add($k)
            return $true
        }

        function Test-Emitted {
            param($Ctx, [string]$Id)
            if (-not $Id) { return $false }
            return $Ctx.Emitted.Contains($Id.ToLowerInvariant())
        }

        # Fetch an external resource (public IP, subnet, WAF policy, NIC) and
        # reshape to { id, name, type, location, resourceGroup, properties }.
        function Resolve-External {
            param($Ctx, [string]$Id)
            if (-not $Id) { return $null }
            $k = $Id.ToLowerInvariant()
            if ($Ctx.FetchCache.ContainsKey($k)) { return $Ctx.FetchCache[$k] }
            $node = $null
            if ($Ctx.Skip) {
                $node = [pscustomobject]([ordered]@{ id = $Id; name = ($Id.TrimEnd('/') -split '/')[-1] })
            }
            else {
                try {
                    $res = Get-AzResource -ResourceId $Id -ExpandProperties -ErrorAction Stop
                    $o = [ordered]@{ id = $res.ResourceId; name = $res.Name }
                    if ($res.ResourceType) { $o['type'] = $res.ResourceType }
                    if ($res.Location) { $o['location'] = $res.Location }
                    if ($res.ResourceGroupName) { $o['resourceGroup'] = $res.ResourceGroupName }
                    if ($res.Properties) { $o['properties'] = $res.Properties }
                    $node = [pscustomobject]$o
                }
                catch {
                    Write-Warning "Could not resolve '$Id': $($_.Exception.Message)"
                    $node = [pscustomobject]([ordered]@{
                            id   = $Id
                            name = ($Id.TrimEnd('/') -split '/')[-1]
                            note = "Not retrieved: $($_.Exception.Message)"
                        })
                }
            }
            $Ctx.FetchCache[$k] = $node
            return $node
        }

        # External resource as a nested child (full first time, id string after).
        function New-ExternalChild {
            param($Ctx, [string]$Id)
            if (-not $Id) { return $null }
            if (-not (Enter-Emit $Ctx $Id)) { return $Id }   # id string -> reference edge
            return (Resolve-External $Ctx $Id)
        }

        # =================================================================
        #  backend health (live probe results from the backendhealth API)
        # =================================================================

        # POST .../backendhealth returns 202 with a Location header pointing
        # at the async operation; poll that URL with GET until it completes.
        function Get-AgwBackendHealth {
            param([string]$GatewayId)
            if (-not (Get-Command Invoke-AzRestMethod -ErrorAction SilentlyContinue)) {
                Write-Warning "Invoke-AzRestMethod not found (Az.Accounts). Skipping backend health."
                return $null
            }
            try {
                Write-Verbose "Requesting backend health for '$GatewayId'."
                $res = Invoke-AzRestMethod -Method POST -Path "$GatewayId/backendhealth?api-version=2025-05-01" -ErrorAction Stop
                if ($res.StatusCode -eq 200 -and $res.Content) { return ($res.Content | ConvertFrom-Json) }
                if ($res.StatusCode -ne 202) {
                    Write-Warning "backendhealth returned HTTP $($res.StatusCode). Skipping backend health."
                    return $null
                }
                $location = $res.Headers.Location
                if (-not $location) {
                    Write-Warning "backendhealth 202 response carried no Location header. Skipping backend health."
                    return $null
                }
                # poll the async operation result (up to ~5 minutes)
                for ($i = 0; $i -lt 60; $i++) {
                    $poll = Invoke-AzRestMethod -Method GET -Uri $location.AbsoluteUri -ErrorAction Stop
                    if ($poll.StatusCode -eq 200 -and $poll.Content) { return ($poll.Content | ConvertFrom-Json) }
                    if ($poll.StatusCode -ne 202 -and $poll.StatusCode -ne 200) {
                        Write-Warning "backendhealth poll returned HTTP $($poll.StatusCode). Skipping backend health."
                        return $null
                    }
                    Start-Sleep -Seconds 5
                }
                Write-Warning "backendhealth did not complete in time. Skipping backend health."
                return $null
            }
            catch {
                Write-Warning "Could not retrieve backend health: $($_.Exception.Message)"
                return $null
            }
        }

        # Flatten the backendhealth response (pools -> settings -> servers)
        # into a map keyed by BOTH the backend NIC id (VM backends) and the
        # backend address / FQDN (IP backends) -> { health, healthProbeLog },
        # keeping the worst entry when a backend is probed through several
        # pools / settings.
        function Add-HealthEntry {
            param($Map, [string]$Key, $Entry)
            if (-not $Key) { return }
            $kk = $Key.ToLowerInvariant()
            $existing = $Map[$kk]
            if (-not $existing -or ($existing.health -ieq 'Healthy' -and $Entry.health -and $Entry.health -ine 'Healthy')) {
                $Map[$kk] = $Entry
            }
        }

        function ConvertTo-HealthMap {
            param($Health)
            $map = @{}
            foreach ($pool in @(Get-PropValue $Health 'backendAddressPools')) {
                foreach ($coll in @(Get-PropValue $pool 'backendHttpSettingsCollection')) {
                    foreach ($server in @(Get-PropValue $coll 'servers')) {
                        $entry = [pscustomobject]@{
                            health         = Get-PropValue $server 'health'
                            healthProbeLog = Get-PropValue $server 'healthProbeLog'
                        }
                        # VM backends: key by the backend NIC id.
                        $ipcId = Get-RefId (Get-PropValue $server 'ipConfiguration')
                        if ($ipcId -and $ipcId -match '(?i)^(.*/networkInterfaces/[^/]+)/ipConfigurations/') {
                            Add-HealthEntry $map $Matches[1] $entry
                        }
                        # IP / FQDN backends: key by the server address.
                        $addr = Get-PropValue $server 'address'
                        if ($addr) { Add-HealthEntry $map $addr $entry }
                    }
                }
            }
            return $map
        }

        # Attach health / healthProbeLog to a NIC node. Only full nodes get
        # the details; id-string reference edges pass through untouched.
        function Add-NicHealth {
            param($Ctx, $Node)
            if ($null -eq $Node -or $Node -is [string]) { return $Node }
            $id = Get-PropValue $Node 'id'
            if (-not $id) { return $Node }
            $entry = $Ctx.HealthByNic[$id.ToLowerInvariant()]
            if ($entry -and $entry.health) {
                $Node | Add-Member -NotePropertyName 'health' -NotePropertyValue $entry.health -Force
                if ($entry.healthProbeLog) {
                    $Node | Add-Member -NotePropertyName 'healthProbeLog' -NotePropertyValue $entry.healthProbeLog -Force
                }
            }
            return $Node
        }

        # =================================================================
        #  node builders (each returns a full node OR an id string reference)
        # =================================================================

        function New-LookupNode {
            param($Ctx, [string]$Id, [string[]]$Skip)
            if (-not $Id) { return $null }
            $k = $Id.ToLowerInvariant()
            $res = $Ctx.ById[$k]
            if (-not $res -or -not (Enter-Emit $Ctx $Id)) { return $Id }
            $node = [ordered]@{ id = (Get-PropValue $res 'id'); name = (Get-PropValue $res 'name') }
            $node['properties'] = [pscustomobject](Copy-Props $res $Skip)
            return [pscustomobject]$node
        }

        function New-BackendSettingsNode {
            param($Ctx, [string]$Id)
            if (-not $Id) { return $null }
            $k = $Id.ToLowerInvariant()
            $bs = $Ctx.ById[$k]
            if (-not $bs -or -not (Enter-Emit $Ctx $Id)) { return $Id }
            $node = [ordered]@{ id = (Get-PropValue $bs 'id'); name = (Get-PropValue $bs 'name') }
            $props = Copy-Props $bs @('probe')
            # health probes are owned by the gateway: reference by id string.
            $probeId = Get-RefId (Get-PropValue $bs 'probe')
            if ($probeId) { $props['probe'] = $probeId }
            $node['properties'] = [pscustomobject]$props
            return [pscustomobject]$node
        }

        # A redirect configuration is owned by the rule that references it and
        # bridges two listeners: the source listener (the rule's own listener)
        # and the target listener it redirects to. Both are gateway-owned, so
        # they are referenced by id string (reference edges).
        function New-RedirectNode {
            param($Ctx, [string]$Id, [string]$SourceListenerId)
            if (-not $Id) { return $null }
            $k = $Id.ToLowerInvariant()
            $rc = $Ctx.ById[$k]
            if (-not $rc -or -not (Enter-Emit $Ctx $Id)) { return $Id }
            $node = [ordered]@{ id = (Get-PropValue $rc 'id'); name = (Get-PropValue $rc 'name') }
            $props = Copy-Props $rc @('targetListener')
            if ($SourceListenerId) { $props['sourceListener'] = $SourceListenerId }
            $tlId = Get-RefId (Get-PropValue $rc 'targetListener')
            if ($tlId) { $props['targetListener'] = $tlId }
            $node['properties'] = [pscustomobject]$props
            return [pscustomobject]$node
        }

        # Build a backend target node for an IP / FQDN backend address. It gets
        # a synthetic id (so it is promoted to a node) and carries its live
        # probe result as health / healthProbeLog (looked up by IP or FQDN),
        # so an unhealthy backend renders as a red error node.
        function New-TargetNode {
            param($Ctx, [string]$PoolId, $BackendAddress)
            $ip = Get-PropValue $BackendAddress 'ipAddress'
            $fqdn = Get-PropValue $BackendAddress 'fqdn'
            $key = if ($ip) { $ip } elseif ($fqdn) { $fqdn } else { $null }
            if (-not $key) { return $null }
            $node = [ordered]@{
                id   = ('{0}/backendAddresses/{1}' -f $PoolId.TrimEnd('/'), $key)
                name = $key
            }
            $entry = $null
            if ($ip) { $entry = $Ctx.HealthByNic[$ip.ToLowerInvariant()] }
            if (-not $entry -and $fqdn) { $entry = $Ctx.HealthByNic[$fqdn.ToLowerInvariant()] }
            if ($entry -and $entry.health) {
                $node['health'] = $entry.health
                if ($entry.healthProbeLog) { $node['healthProbeLog'] = $entry.healthProbeLog }
            }
            $tprops = [ordered]@{}
            if ($ip) { $tprops['ipAddress'] = $ip }
            if ($fqdn) { $tprops['fqdn'] = $fqdn }
            $node['properties'] = [pscustomobject]$tprops
            return [pscustomobject]$node
        }

        function New-PoolNode {
            param($Ctx, [string]$Id)
            if (-not $Id) { return $null }
            $k = $Id.ToLowerInvariant()
            $pool = $Ctx.ById[$k]
            if (-not $pool -or -not (Enter-Emit $Ctx $Id)) { return $Id }
            $node = [ordered]@{ id = (Get-PropValue $pool 'id'); name = (Get-PropValue $pool 'name') }
            $props = Copy-Props $pool @('backendAddresses', 'backendIPConfigurations')
            # IP / FQDN backend targets -> nodes carrying live health (so an
            # unhealthy backend renders red). VM backends are handled below via
            # their NIC ip-configurations.
            $poolId = Get-PropValue $pool 'id'
            $targetNodes = @(@(Get-PropValue $pool 'backendAddresses') | Where-Object { $_ } | ForEach-Object { New-TargetNode $Ctx $poolId $_ } | Where-Object { $_ })
            if ($targetNodes.Count -gt 0) { $props['targets'] = @($targetNodes) }
            # VM backends: NIC ip-configurations -> resolve NIC -> ipConfig.
            $nicIds = [ordered]@{}
            foreach ($bic in @(Get-PropValue $pool 'backendIPConfigurations')) {
                $bicId = Get-RefId $bic
                if (-not $bicId) { continue }
                if ($bicId -match '(?i)^(.*/networkInterfaces/[^/]+)/ipConfigurations/') { $nicIds[$Matches[1].ToLowerInvariant()] = $Matches[1] }
                else { $nicIds[$bicId.ToLowerInvariant()] = $bicId }
            }
            if ($nicIds.Count -gt 0) {
                $nics = @($nicIds.Values | ForEach-Object { Add-NicHealth $Ctx (New-ExternalChild $Ctx $_) })
                $props['networkInterfaces'] = @($nics)
            }
            $node['properties'] = [pscustomobject]$props
            return [pscustomobject]$node
        }

        function New-PathRuleNode {
            param($Ctx, $Pr)
            $id = Get-PropValue $Pr 'id'
            if ($id) { [void](Enter-Emit $Ctx $id) }
            $node = [ordered]@{}
            if ($id) { $node['id'] = $id }
            $nm = Get-PropValue $Pr 'name'
            if ($nm) { $node['name'] = $nm }
            $props = [ordered]@{}
            $paths = Get-PropValue $Pr 'paths'
            if ($paths) { $props['paths'] = ConvertTo-CleanValue $paths }
            $rwId = Get-RefId (Get-PropValue $Pr 'rewriteRuleSet')
            if ($rwId) { $props['rewriteRuleSet'] = (New-LookupNode $Ctx $rwId) }
            $bsId = Get-RefId (Get-PropValue $Pr 'backendHttpSettings')
            if ($bsId) { $props['backendSettings'] = (New-BackendSettingsNode $Ctx $bsId) }
            $poolId = Get-RefId (Get-PropValue $Pr 'backendAddressPool')
            if ($poolId) { $props['backendAddressPool'] = (New-PoolNode $Ctx $poolId) }
            $redId = Get-RefId (Get-PropValue $Pr 'redirectConfiguration')
            if ($redId) { $props['redirectConfiguration'] = (New-RedirectNode $Ctx $redId) }
            $node['properties'] = [pscustomobject]$props
            return [pscustomobject]$node
        }

        function New-UrlPathMapNode {
            param($Ctx, [string]$Id)
            if (-not $Id) { return $null }
            $k = $Id.ToLowerInvariant()
            $upm = $Ctx.ById[$k]
            if (-not $upm -or -not (Enter-Emit $Ctx $Id)) { return $Id }
            $node = [ordered]@{ id = (Get-PropValue $upm 'id'); name = (Get-PropValue $upm 'name') }
            $props = [ordered]@{}
            $dbsId = Get-RefId (Get-PropValue $upm 'defaultBackendHttpSettings')
            if ($dbsId) { $props['defaultBackendSettings'] = (New-BackendSettingsNode $Ctx $dbsId) }
            $dpoolId = Get-RefId (Get-PropValue $upm 'defaultBackendAddressPool')
            if ($dpoolId) { $props['defaultBackendAddressPool'] = (New-PoolNode $Ctx $dpoolId) }
            $drwId = Get-RefId (Get-PropValue $upm 'defaultRewriteRuleSet')
            if ($drwId) { $props['defaultRewriteRuleSet'] = (New-LookupNode $Ctx $drwId) }
            $dredId = Get-RefId (Get-PropValue $upm 'defaultRedirectConfiguration')
            if ($dredId) { $props['defaultRedirectConfiguration'] = (New-RedirectNode $Ctx $dredId) }
            $prNodes = @(@(Get-PropValue $upm 'pathRules') | Where-Object { $_ } | ForEach-Object { New-PathRuleNode $Ctx $_ })
            if ($prNodes.Count -gt 0) { $props['pathRules'] = @($prNodes) }
            $node['properties'] = [pscustomobject]$props
            return [pscustomobject]$node
        }

        function New-RuleNode {
            param($Ctx, $Rule)
            $id = Get-PropValue $Rule 'id'
            [void](Enter-Emit $Ctx $id)
            $node = [ordered]@{ id = $id; name = (Get-PropValue $Rule 'name') }
            $props = [ordered]@{}
            foreach ($pn in 'ruleType', 'priority') {
                $v = Get-PropValue $Rule $pn
                if ($null -ne $v) { $props[$pn] = $v }
            }
            $rwId = Get-RefId (Get-PropValue $Rule 'rewriteRuleSet')
            if ($rwId) { $props['rewriteRuleSet'] = (New-LookupNode $Ctx $rwId) }
            $upmId = Get-RefId (Get-PropValue $Rule 'urlPathMap')
            if ($upmId) {
                $props['urlPathMap'] = (New-UrlPathMapNode $Ctx $upmId)
            }
            else {
                $bsId = Get-RefId (Get-PropValue $Rule 'backendHttpSettings')
                if ($bsId) { $props['backendSettings'] = (New-BackendSettingsNode $Ctx $bsId) }
                $poolId = Get-RefId (Get-PropValue $Rule 'backendAddressPool')
                if ($poolId) { $props['backendAddressPool'] = (New-PoolNode $Ctx $poolId) }
            }
            $redId = Get-RefId (Get-PropValue $Rule 'redirectConfiguration')
            if ($redId) {
                $srcLid = Get-RefId (Get-PropValue $Rule 'httpListener')
                if (-not $srcLid) { $srcLid = Get-RefId (Get-PropValue $Rule 'listener') }
                $props['redirectConfiguration'] = (New-RedirectNode $Ctx $redId $srcLid)
            }
            $node['properties'] = [pscustomobject]$props
            return [pscustomobject]$node
        }

        function New-ListenerNode {
            param($Ctx, $Listener, $Rules)
            $id = Get-PropValue $Listener 'id'
            [void](Enter-Emit $Ctx $id)
            $node = [ordered]@{ id = $id; name = (Get-PropValue $Listener 'name') }
            $props = [ordered]@{}
            foreach ($pn in 'protocol', 'hostName', 'hostNames', 'requireServerNameIndication') {
                $v = Get-PropValue $Listener $pn
                if ($null -ne $v) { $props[$pn] = $v }
            }
            # frontend IP / certificate / WAF policy are owned elsewhere: id refs.
            $feId = Get-RefId (Get-PropValue $Listener 'frontendIPConfiguration')
            if ($feId) { $props['frontendIPConfiguration'] = $feId }
            $portId = Get-RefId (Get-PropValue $Listener 'frontendPort')
            if ($portId) { $props['frontendPort'] = (New-LookupNode $Ctx $portId) }
            $certId = Get-RefId (Get-PropValue $Listener 'sslCertificate')
            if ($certId) { $props['sslCertificate'] = $certId }
            $wafId = Get-RefId (Get-PropValue $Listener 'firewallPolicy')
            if ($wafId) { $props['firewallPolicy'] = $wafId }
            if ($Rules -and @($Rules).Count -gt 0) {
                $props['rules'] = @(@($Rules) | ForEach-Object { New-RuleNode $Ctx $_ })
            }
            $node['properties'] = [pscustomobject]$props
            return [pscustomobject]$node
        }

        function New-FrontendNode {
            param($Ctx, $Fe)
            $id = Get-PropValue $Fe 'id'
            [void](Enter-Emit $Ctx $id)
            $node = [ordered]@{ id = $id; name = (Get-PropValue $Fe 'name') }
            $props = [ordered]@{}
            $pipId = Get-RefId (Get-PropValue $Fe 'publicIPAddress')
            $subnetId = Get-RefId (Get-PropValue $Fe 'subnet')
            $privIp = Get-PropValue $Fe 'privateIPAddress'
            if ($pipId) { $props['frontendType'] = 'Public' }
            elseif ($subnetId -or $privIp) { $props['frontendType'] = 'Private' }
            if ($privIp) {
                $props['privateIPAddress'] = $privIp
                $alloc = Get-PropValue $Fe 'privateIPAllocationMethod'
                if ($alloc) { $props['privateIPAllocationMethod'] = $alloc }
            }
            if ($pipId) { $props['publicIPAddress'] = (New-ExternalChild $Ctx $pipId) }
            if ($subnetId) { $props['subnet'] = (New-ExternalChild $Ctx $subnetId) }
            $node['properties'] = [pscustomobject]$props
            return [pscustomobject]$node
        }

        function New-GatewayIpConfigNode {
            param($Ctx, $Gic)
            $id = Get-PropValue $Gic 'id'
            [void](Enter-Emit $Ctx $id)
            $node = [ordered]@{ id = $id; name = (Get-PropValue $Gic 'name') }
            $props = [ordered]@{}
            $subnetId = Get-RefId (Get-PropValue $Gic 'subnet')
            if ($subnetId) { $props['subnet'] = (New-ExternalChild $Ctx $subnetId) }
            $node['properties'] = [pscustomobject]$props
            return [pscustomobject]$node
        }

        Assert-AzReady
    }

    process {
        # ---- resolve the gateway ------------------------------------------
        $ag = $null
        switch ($PSCmdlet.ParameterSetName) {
            'ByObject' { $ag = $ApplicationGateway }
            'ByName' {
                Write-Verbose "Fetching Application Gateway '$Name' in '$ResourceGroupName'."
                $ag = Get-AzApplicationGateway -Name $Name -ResourceGroupName $ResourceGroupName -ErrorAction Stop
            }
            'Interactive' {
                Write-Verbose "Listing Application Gateways in the current subscription."
                $all = @(Get-AzApplicationGateway -ErrorAction Stop)
                if ($all.Count -eq 0) { throw "No Application Gateways found in the current subscription." }
                if ($all.Count -eq 1) {
                    $ag = $all[0]
                }
                else {
                    Write-Host "Select an Application Gateway to export:"
                    for ($i = 0; $i -lt $all.Count; $i++) {
                        Write-Host ("  [{0}] {1}  ({2})" -f $i, $all[$i].Name, $all[$i].ResourceGroupName)
                    }
                    $choice = Read-Host "Enter number (0-$($all.Count - 1))"
                    if ($choice -notmatch '^\d+$' -or [int]$choice -ge $all.Count) { throw "Invalid selection." }
                    $ag = $all[[int]$choice]
                }
            }
        }
        if ($null -eq $ag) { throw "Could not resolve an Application Gateway." }

        $agName = $ag.Name
        Write-Verbose "Exporting Application Gateway '$agName'."

        # ---- plain, method-free copy of the gateway -----------------------
        $plain = ConvertTo-PlainObject $ag
        $agId = Get-PropValue $plain 'id'
        if (-not $agId) { $agId = $ag.Id }
        $agLocation = Get-PropValue $plain 'location'
        $agResourceGroup = $ag.ResourceGroupName
        if (-not $agResourceGroup -and $agId -match '(?i)/resourcegroups/([^/]+)/') { $agResourceGroup = $Matches[1] }
        $subId = $null
        if ($agId -match '(?i)^/subscriptions/([^/]+)/') { $subId = $Matches[1] }

        # ---- index every sub-resource by id -------------------------------
        $ctx = @{
            ById        = @{}
            Emitted     = (New-Object System.Collections.Generic.HashSet[string])
            FetchCache  = @{}
            Skip        = [bool]$SkipConnectedResources
            HealthByNic = @{}
        }

        # ---- live backend health (async POST -> poll Location header) -----
        $backendHealth = Get-AgwBackendHealth $agId
        if ($backendHealth) { $ctx.HealthByNic = ConvertTo-HealthMap $backendHealth }
        $collections = @(
            'FrontendIPConfigurations', 'FrontendPorts', 'SslCertificates',
            'AuthenticationCertificates', 'TrustedRootCertificates', 'SslProfiles',
            'Probes', 'BackendAddressPools', 'BackendHttpSettingsCollection',
            'BackendSettingsCollection', 'HttpListeners', 'Listeners',
            'RequestRoutingRules', 'RoutingRules', 'UrlPathMaps', 'RewriteRuleSets',
            'RedirectConfigurations', 'GatewayIPConfigurations', 'PrivateLinkConfigurations'
        )
        foreach ($cn in $collections) {
            foreach ($el in @(Get-PropValue $plain $cn)) {
                $eid = Get-PropValue $el 'id'
                if ($eid) { $ctx.ById[$eid.ToLowerInvariant()] = $el }
            }
        }
        # path rules live inside url path maps
        foreach ($upm in @(Get-PropValue $plain 'UrlPathMaps')) {
            foreach ($pr in @(Get-PropValue $upm 'PathRules')) {
                $prId = Get-PropValue $pr 'id'
                if ($prId) { $ctx.ById[$prId.ToLowerInvariant()] = $pr }
            }
        }
        # group request routing rules by the listener they use
        $rulesByListener = @{}
        foreach ($rn in 'RequestRoutingRules', 'RoutingRules') {
            foreach ($r in @(Get-PropValue $plain $rn)) {
                $lid = Get-RefId (Get-PropValue $r 'httpListener')
                if (-not $lid) { $lid = Get-RefId (Get-PropValue $r 'listener') }
                if ($lid) {
                    $lk = $lid.ToLowerInvariant()
                    if (-not $rulesByListener.ContainsKey($lk)) { $rulesByListener[$lk] = New-Object System.Collections.ArrayList }
                    [void]$rulesByListener[$lk].Add($r)
                }
            }
        }

        # ---- assemble gateway properties (the requested hierarchy) --------
        $gp = [ordered]@{}
        $sku = Get-PropValue $plain 'sku'
        if ($sku) {
            $gp['sku'] = ConvertTo-CleanValue $sku
            $tier = Get-PropValue $sku 'tier'; if ($tier) { $gp['tier'] = $tier }
            $cap = Get-PropValue $sku 'capacity'
            if ($null -ne $cap) { $gp['capacity'] = $cap; $gp['instanceCount'] = $cap }
        }
        foreach ($pn in 'enableHttp2', 'enableFips', 'operationalState', 'provisioningState') {
            $v = Get-PropValue $plain $pn
            if ($null -ne $v) { $gp[$pn] = $v }
        }
        $asc = Get-PropValue $plain 'autoscaleConfiguration'
        if ($asc) { $gp['autoscaleConfiguration'] = ConvertTo-CleanValue $asc }
        $sp = Get-PropValue $plain 'sslPolicy'
        if ($sp) { $gp['sslPolicy'] = ConvertTo-CleanValue $sp }
        $wafConfig = Get-PropValue $plain 'webApplicationFirewallConfiguration'
        if ($wafConfig) { $gp['webApplicationFirewallConfiguration'] = ConvertTo-CleanValue $wafConfig }

        # frontend IP configurations (public / private)
        $feNodes = @(@(Get-PropValue $plain 'frontendIPConfigurations') | Where-Object { $_ } | ForEach-Object { New-FrontendNode $ctx $_ })
        if ($feNodes.Count -gt 0) { $gp['frontendIPConfigurations'] = @($feNodes) }

        # gateway IP configurations (subnet attachment)
        $gicNodes = @(@(Get-PropValue $plain 'gatewayIPConfigurations') | Where-Object { $_ } | ForEach-Object { New-GatewayIpConfigNode $ctx $_ })
        if ($gicNodes.Count -gt 0) { $gp['gatewayIPConfigurations'] = @($gicNodes) }

        # WAF / firewall policy
        $wafId = Get-RefId (Get-PropValue $plain 'firewallPolicy')
        if ($wafId) { $gp['firewallPolicy'] = (New-ExternalChild $ctx $wafId) }

        # SSL certificates
        $certNodes = @(@(Get-PropValue $plain 'sslCertificates') | Where-Object { $_ } | ForEach-Object { New-LookupNode $ctx (Get-PropValue $_ 'id') })
        if ($certNodes.Count -gt 0) { $gp['sslCertificates'] = @($certNodes) }

        # HTTP listeners -> rules -> rewrites / settings / pools -> NIC -> ipconfig
        $listeners = @(Get-PropValue $plain 'httpListeners')
        if (-not $listeners -or @($listeners).Count -eq 0) { $listeners = @(Get-PropValue $plain 'listeners') }
        $listenerNodes = New-Object System.Collections.ArrayList
        foreach ($l in @($listeners)) {
            if (-not $l) { continue }
            $lid = Get-PropValue $l 'id'
            $rules = $null
            if ($lid -and $rulesByListener.ContainsKey($lid.ToLowerInvariant())) { $rules = $rulesByListener[$lid.ToLowerInvariant()] }
            [void]$listenerNodes.Add((New-ListenerNode $ctx $l $rules))
        }
        if ($listenerNodes.Count -gt 0) { $gp['httpListeners'] = @($listenerNodes) }

        # health probes (owned by the gateway)
        $probeNodes = @(@(Get-PropValue $plain 'probes') | Where-Object { $_ } | ForEach-Object { New-LookupNode $ctx (Get-PropValue $_ 'id') })
        if ($probeNodes.Count -gt 0) { $gp['probes'] = @($probeNodes) }

        # anything not reached by the flow above (unused pools, certs, ...)
        $additional = New-Object System.Collections.ArrayList
        foreach ($el in $ctx.ById.Values) {
            $eid = Get-PropValue $el 'id'
            if ($eid -and -not $ctx.Emitted.Contains($eid.ToLowerInvariant())) {
                [void]$ctx.Emitted.Add($eid.ToLowerInvariant())
                [void]$additional.Add((ConvertTo-CleanResource $el))
            }
        }
        if ($additional.Count -gt 0) { $gp['additionalResources'] = @($additional) }

        $gateway = [ordered]@{
            id            = $agId
            name          = $agName
            type          = 'Microsoft.Network/applicationGateways'
            location      = $agLocation
            resourceGroup = $agResourceGroup
            properties    = [pscustomobject]$gp
        }

        # ---- wrapper ------------------------------------------------------
        $export = [ordered]@{
            applicationGatewayName = $agName
            exportedAt             = (Get-Date).ToString('o')
            subscriptionId         = $subId
            resourceGroup          = $agResourceGroup
            location               = $agLocation
            applicationGateway     = [pscustomobject]$gateway
        }
        $exportObj = [pscustomobject]$export

        # ---- resolve output path ------------------------------------------
        $scriptRoot = $PSScriptRoot
        if (-not $scriptRoot) { $scriptRoot = (Get-Location).Path }
        $safeName = ($agName -replace '[^\w\.\-]', '_')
        $target = $OutputPath
        if (-not $target) {
            $target = Join-Path (Join-Path $scriptRoot 'data') "$safeName-appgw.json"
        }
        elseif (Test-Path -LiteralPath $target -PathType Container) {
            $target = Join-Path $target "$safeName-appgw.json"
        }
        elseif ($target -notmatch '\.json$') {
            $target = Join-Path $target "$safeName-appgw.json"
        }
        $dir = Split-Path -Parent $target
        if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
        if ((Test-Path -LiteralPath $target) -and -not $Force) {
            throw "Output file '$target' already exists. Use -Force to overwrite."
        }

        $exportObj | ConvertTo-Json -Depth 100 | Set-Content -LiteralPath $target -Encoding utf8

        Write-Host "Exported Application Gateway '$agName' to: $target"
        Write-Host ("  resource nodes: {0}" -f $ctx.Emitted.Count)
        if ($ctx.HealthByNic.Count -gt 0) {
            $unhealthy = @($ctx.HealthByNic.Values | Where-Object { $_.health -and $_.health -ine 'Healthy' }).Count
            Write-Host ("  backend health: {0} backend NIC(s), {1} not Healthy" -f $ctx.HealthByNic.Count, $unhealthy)
        }
        Write-Host "Start the visualizer (python start.py) and load this file from the data folder."

        if ($PassThru) { $exportObj }
    }
}