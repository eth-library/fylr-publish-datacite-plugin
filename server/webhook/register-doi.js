const https = require('https');
const http = require('http');

// Parse info.json from command line argument
let info;
if (process.argv.length >= 3) {
    try {
        info = JSON.parse(process.argv[2]);
    } catch (e) {
        console.error('Unable to parse info.json argument:', e.message);
        process.exit(1);
    }
}

// Read stdin
let input = '';
process.stdin.on('data', d => {
    try {
        input += d.toString();
    } catch (e) {
        console.error(`Could not read input into string: ${e.message}`, e.stack);
        process.exit(1);
    }
});

process.stdin.on('end', () => {
    (async () => {
        try {
            await main();
        } catch (e) {
            console.error('Unhandled error:', e.message, e.stack);
            console.log(JSON.stringify({
                "error": {
                    "code": "datacite.unhandled_error",
                    "description": e.message
                }
            }));
            process.exit(1);
        }
    })();
});

async function main() {
    // Parse stdin payload
    let data;
    try {
        data = JSON.parse(input);
    } catch (e) {
        console.error('Could not parse stdin input:', e.message);
        console.log(JSON.stringify({ "error": { "code": "datacite.invalid_input", "description": "Invalid JSON input" } }));
        process.exit(1);
    }

    // Merge config from info.json if not present in stdin (webhook pattern)
    if (!data.info) {
        data.info = {};
    }
    if (!data.info.config && info && info.config) {
        data.info.config = info.config;
    }

    // Extract plugin config
    const pluginConfig = getNestedValue(info || data.info, 'config.plugin.fylr-plugin-datacite.config');
    if (!pluginConfig) {
        console.error('Plugin config not found in info.json');
        console.log(JSON.stringify({ "error": { "code": "datacite.config.not_found", "description": "Plugin configuration not found" } }));
        process.exit(0);
    }

    // Read repository profile identifier from webhook URL query param (?repository=myid)
    const profileId = info && info.request && info.request.query && info.request.query.repository && info.request.query.repository[0];
    if (!profileId) {
        console.error('Missing ?repository= query parameter in webhook URL');
        console.log(JSON.stringify({ "error": { "code": "datacite.config.missing_profile_id", "description": "Webhook URL must include ?repository=<profile-id>" } }));
        process.exit(0);
    }

    // Find the matching profile
    const allProfiles = (pluginConfig.datacite_profiles && pluginConfig.datacite_profiles.profiles) || [];
    const dataciteConfig = allProfiles.find(p => p.id === profileId);
    if (!dataciteConfig) {
        console.error(`No datacite profile found with id "${profileId}"`);
        console.log(JSON.stringify({ "error": { "code": "datacite.config.profile_not_found", "description": `No profile configured with id "${profileId}"` } }));
        process.exit(0);
    }

    // Filter field mappings for this profile
    const allFieldMappings = (pluginConfig.datacite_field_mappings && pluginConfig.datacite_field_mappings.field_mappings) || [];
    const fieldMappings = allFieldMappings.filter(m => m.profile_id === profileId);

    // Validate required config
    if (!dataciteConfig.repository_id || !dataciteConfig.password || !dataciteConfig.doi_prefix) {
        console.error('Missing required DataCite config (repository_id, password, doi_prefix)');
        console.log(JSON.stringify({
            "error": {
                "code": "datacite.config.missing",
                "description": "Required configuration missing: repository_id, password, and doi_prefix must be set"
            }
        }));
        process.exit(0);
    }

    const apiUrl = dataciteConfig.api_url || 'https://api.test.datacite.org';
    const collectorName = dataciteConfig.collector_name || 'datacite';
    const publishAsFindable = dataciteConfig.publish_as_findable || false;
    const detailUrlTemplate = dataciteConfig.detail_url_template || '';
    const doiResolverUrl = (dataciteConfig.doi_resolver_url || 'https://doi.org').replace(/\/$/, '');
    const doiUniqueIdField = dataciteConfig.doi_unique_id_field || 'systemobjectid';

    // Validate findable requires detail URL
    if (publishAsFindable && !detailUrlTemplate) {
        console.error('publish_as_findable requires detail_url_template to be set');
        console.log(JSON.stringify({
            "error": {
                "code": "datacite.config.missing_url",
                "description": "Publishing as Findable requires a Detail URL Template"
            }
        }));
        process.exit(0);
    }

    // Get access tokens for fylr API callbacks
    // Use internal api_url for publish to avoid proxy interference
    const fylrApiUrl = (info && info.api_url) || (info && info.external_url) || '';
    const accessToken = (info && info.plugin_user_access_token) || (info && info.api_user_access_token) || '';
    // const sessionToken = (info && info.api_user_access_token) || '';

    // DataCite Basic Auth header
    const dataciteAuth = 'Basic ' + Buffer.from(dataciteConfig.repository_id + ':' + dataciteConfig.password).toString('base64');

    const objects = data.objects || [];
    if (objects.length === 0) {
        // console.error('No objects to process');
        console.log(JSON.stringify({ "objects": [] }));
        process.exit(0);
    }

    // const results = [];
    const errors = [];
    const warnings = [];
    // warnings.push(`DEBUG: Processing ${objects.length} object(s) for DOI registration`);

    for (const obj of objects) {
        const systemObjectId = obj._system_object_id;
        const objecttype = obj._objecttype;
        const uuid = obj._uuid;

        if (!systemObjectId || !objecttype) {
            errors.push({ system_object_id: systemObjectId, error: 'Missing _system_object_id or _objecttype' });
            continue;
        }

        // warnings.push(`DEBUG: Processing object ${systemObjectId} (type: ${objecttype}, uuid: ${uuid}). obj top-level keys: ${Object.keys(obj).join(',')}. has _current: ${!!obj._current}. ${fieldMappings.length} field mapping(s) for profile "${profileId}".`);

        // Resolve field mappings
        const sourceObj = selectSourceObject(obj);
        const mappedFields = {};
        const relatedIdentifiers = [];
        for (const mapping of fieldMappings) {
            const dataciteField = mapping.datacite_field;
            const fylrPath = mapping.fylr_field_path;
            const defaultValue = mapping.default_value;

            if (!dataciteField) continue;

            // warnings.push(`DEBUG: Resolving mapping "${dataciteField}": expression="${fylrPath}" default="${defaultValue}" sourceObj.${objecttype} keys: ${sourceObj[objecttype] ? Object.keys(sourceObj[objecttype]).join(',') : 'MISSING'}`);
            const resolvedValue = await resolveExpressionAsync(fylrPath, sourceObj, objecttype, fylrApiUrl, accessToken, warnings);
            const value = resolvedValue || defaultValue || '';
            // warnings.push(`DEBUG: Field mapping "${dataciteField}" path="${fylrPath}" resolved="${resolvedValue}" used="${value}"`);

            // "relatedIdentifier, <type>, <relationType>" — collect separately
            const parts = dataciteField.split(',').map(s => s.trim());
            if (parts[0] === 'relatedIdentifier' && parts.length === 3) {
                if (value) relatedIdentifiers.push({
                    relatedIdentifier: value,
                    relatedIdentifierType: parts[1],
                    relationType: parts[2]
                });
            } else {
                mappedFields[dataciteField] = value;
            }
        }

        // Construct DOI
        let doi_suffix = '';
        if (doiUniqueIdField === 'systemobjectid') {
            doi_suffix = systemObjectId;
        } else if (doiUniqueIdField === 'uuid') {
            doi_suffix = uuid || systemObjectId;
        } else {
            // Strip objecttype prefix if present (e.g. "haustieranatomie.titel" -> "titel")
            let resolvedPath = doiUniqueIdField;
            if (resolvedPath && resolvedPath.startsWith(objecttype + '.')) {
                resolvedPath = resolvedPath.slice(objecttype.length + 1);
            }

            const resolvedValue = await resolveFieldPathAsync(sourceObj, objecttype, resolvedPath, fylrApiUrl, accessToken, warnings);
            if (resolvedValue) {
                doi_suffix = resolvedValue;
            } else {
                errors.push({ system_object_id: systemObjectId, error: `DOI unique ID field "${doiUniqueIdField}" could not be resolved` });
                continue;
            }
        }

        if (!doi_suffix) {
            errors.push({ system_object_id: systemObjectId, error: 'DOI unique ID field resolved to empty value' });
            continue;
        }

        doi_suffix = String(doi_suffix).replace(/[^a-zA-Z0-9._\-]/g, '-');

        const doi = dataciteConfig.doi_prefix + doi_suffix;
        const doiPrefix = doi.split('/')[0];

        // Construct landing URL
        const landingUrl = detailUrlTemplate.replace(/%system_object_id%/g, systemObjectId);

        // Build DataCite JSON:API payload
        const datacitePayload = {
            data: {
                type: "dois",
                attributes: {
                    doi: doi,
                    prefix: doiPrefix,
                    creators: [{ name: mappedFields.creator || ":unkn" }],
                    titles: [{ title: mappedFields.title || ":unkn" }],
                    publisher: { name: mappedFields.publisher || ":unkn" },
                    publicationYear: (() => { const s = mappedFields.publicationYear || mappedFields.date || ''; return parseInt(s) || (s ? new Date(s).getFullYear() : null) || new Date().getFullYear(); })(),
                    types: { resourceTypeGeneral: mappedFields.resourceTypeGeneral || mappedFields.type || "Dataset" },
                    schemaVersion: "http://datacite.org/schema/kernel-4"
                }
            }
        };

        // Set URL if available
        if (landingUrl) {
            datacitePayload.data.attributes.url = landingUrl;
        }

        // Set event for findable DOIs
        if (publishAsFindable) {
            datacitePayload.data.attributes.event = "publish";
        }

        // Optional description
        if (mappedFields.description) {
            datacitePayload.data.attributes.descriptions = [
                { description: mappedFields.description, descriptionType: "Abstract" }
            ];
        }

        // Optional contributor
        if (mappedFields.contributor) {
            datacitePayload.data.attributes.contributors = [
                { name: mappedFields.contributor, contributorType: "Other" }
            ];
        }

        // Optional subjects
        if (mappedFields.subjects) {
            const subjects = String(mappedFields.subjects).split(',').map(s => ({ subject: s.trim() }));
            datacitePayload.data.attributes.subjects = subjects;
        }

        // Optional related identifiers
        if (relatedIdentifiers.length > 0) {
            datacitePayload.data.attributes.relatedIdentifiers = relatedIdentifiers;
        }

        // console.error(`Creating DOI ${doi} at ${apiUrl}/dois`);

        // POST to DataCite REST API
        let dataciteResponse;
        try {
            dataciteResponse = await httpRequest({
                url: apiUrl + '/dois',
                method: 'POST',
                headers: {
                    'Content-Type': 'application/vnd.api+json',
                    'Authorization': dataciteAuth
                },
                body: JSON.stringify(datacitePayload)
            });
        } catch (e) {
            errors.push({ system_object_id: systemObjectId, error: `DataCite request failed: ${e.message}` });
            continue;
        }

        // If DOI already exists (422), try PUT to update
        if (dataciteResponse.statusCode === 422) {
            // console.error(`DOI ${doi} already exists, attempting update via PUT`);
            try {
                dataciteResponse = await httpRequest({
                    url: apiUrl + '/dois/' + encodeURIComponent(doi),
                    method: 'PUT',
                    headers: {
                        'Content-Type': 'application/vnd.api+json',
                        'Authorization': dataciteAuth
                    },
                    body: JSON.stringify(datacitePayload)
                });
            } catch (e) {
                errors.push({ system_object_id: systemObjectId, error: `DataCite update failed: ${e.message}` });
                continue;
            }
        }

        if (dataciteResponse.statusCode >= 200 && dataciteResponse.statusCode < 300) {
            // console.error(`DOI ${doi} registered successfully (status: ${dataciteResponse.statusCode})`);
        } else {
            errors.push({
                system_object_id: systemObjectId,
                error: `DataCite API returned ${dataciteResponse.statusCode}: ${dataciteResponse.body}`
            });
            continue;
        }

        // POST publish entry back to fylr
        if (fylrApiUrl && accessToken) {
            const publishPayload = [{
                _basetype: 'publish',
                publish: {
                    system_object_id: systemObjectId,
                    collector: collectorName,
                    publish_uri: doiResolverUrl + '/' + doi,
                    easydb_uri: landingUrl
                }
            }];

            const publishUrl = fylrApiUrl + '/api/v1/publish';
            const publishBody = JSON.stringify(publishPayload);
            // console.error(`Posting publish entry to ${publishUrl} (collector: ${collectorName})`);

            try {
                const publishResponse = await httpRequest({
                    url: publishUrl,
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': 'Bearer ' + accessToken
                    },
                    body: publishBody
                });

                if (publishResponse.statusCode >= 200 && publishResponse.statusCode < 300) {
                    // console.error(`Publish entry created for object ${systemObjectId}`);
                } else {
                    errors.push({
                        system_object_id: systemObjectId,
                        error: `fylr publish failed: ${publishResponse.statusCode} ${publishResponse.body}`
                    });
                }
            } catch (e) {
                errors.push({
                    system_object_id: systemObjectId,
                    error: `fylr publish request failed: ${e.message}`
                });
            }
        } else {
            errors.push({
                system_object_id: systemObjectId,
                error: 'No fylr API URL or access token available for publish callback'
            });
        }
    }

    // console.error(`Done. ${results.length} DOI(s) registered, ${errors.length} error(s)`);

    // Debug: log top-level keys of info to help identify available fields
    // const infoKeys = info ? Object.keys(info).reduce((acc, k) => { acc[k] = typeof info[k]; return acc; }, {}) : {};
    // console.error('info.json top-level keys:', JSON.stringify(infoKeys));
    // console.error('_debug_profile:', JSON.stringify({ collector_name: collectorName, api_url: apiUrl, fylr_api_url: fylrApiUrl, internal_api_url: info && info.api_url, external_url: info && info.external_url, has_token: !!accessToken, has_session_token: !!sessionToken }));

    console.log(JSON.stringify({ "objects": [], "errors": errors, "warnings": warnings }));
    process.exit(0);
}

/**
 * Selects which version of a webhook object to read field values from.
 *
 * The object itself is the saved version, `_current` is the version BEFORE the save.
 * So `_current` is only used when the object itself came without any field values,
 * e.g. when only its tags were changed. Its field values are then still up to date.
 */
function selectSourceObject(obj) {
    const hasFieldValues = version => Object.keys((version && version[obj._objecttype]) || {}).some(key =>
        !key.startsWith('_') || key.startsWith('_nested:') || key.startsWith('_reverse_nested:'));

    return !hasFieldValues(obj) && hasFieldValues(obj._current) ? obj._current : obj;
}

/**
 * Parses a fylr_field_path value into typed tokens for resolveExpressionAsync.
 *
 * Token types:
 *   literal  – a quoted string ("..." or '...'), with \n and \t escape support
 *   path     – an unquoted dot-path field reference
 *   group    – a (...) conditional block; omitted entirely when any path inside is empty
 *
 * Examples:
 *   type.field + " — " + type.other + "\n"
 *   ("Label: " + type.field + "\n") + ("Other: " + type.other + "\n")
 */
function formatDecimal2(value) {
    if (!value) return '';
    const num = parseFloat(value) / 100;
    if (isNaN(num)) return value;
    // return num.toFixed(2).replace('.', ',');
    return num.toFixed(2);
}

function tokenizeExpression(expression) {
    let i = 0;

    function makePathToken(raw) {
        const pipeIdx = raw.indexOf('|');
        if (pipeIdx === -1) return { type: 'path', value: raw };
        return { type: 'path', value: raw.slice(0, pipeIdx).trim(), format: raw.slice(pipeIdx + 1).trim() };
    }

    function parseString(q) {
        i++; // skip opening quote
        let s = '';
        while (i < expression.length && expression[i] !== q) {
            if (expression[i] === '\\' && i + 1 < expression.length) {
                const n = expression[i + 1];
                s += n === 'n' ? '\n' : n === 't' ? '\t' : n;
                i += 2;
            } else { s += expression[i++]; }
        }
        i++; // skip closing quote
        return s;
    }

    function parseTokenList(stopChar) {
        const result = [];
        let current = '';
        while (i < expression.length && expression[i] !== stopChar) {
            const ch = expression[i];
            if (ch === '"' || ch === "'") {
                const t = current.trim(); if (t) result.push(makePathToken(t)); current = '';
                result.push({ type: 'literal', value: parseString(ch) });
            } else if (ch === '+') {
                const t = current.trim(); if (t) result.push(makePathToken(t)); current = ''; i++;
            } else if (ch === '{' && expression[i + 1] === '{') {
                const t = current.trim(); if (t) result.push(makePathToken(t)); current = '';
                i += 2; // skip '{{'
                let name = '';
                while (i < expression.length && !(expression[i] === '}' && expression[i + 1] === '}')) {
                    name += expression[i++];
                }
                i += 2; // skip '}}'
                result.push({ type: 'variable', name: name.trim() });
            } else if (ch === '(') {
                const t = current.trim(); if (t) result.push(makePathToken(t)); current = '';
                i++; // skip '('
                const groupTokens = parseTokenList(')');
                if (i < expression.length) i++; // skip ')'
                result.push({ type: 'group', tokens: groupTokens });
            } else { current += ch; i++; }
        }
        const t = current.trim(); if (t) result.push(makePathToken(t));
        return result;
    }

    return parseTokenList(undefined);
}

/**
 * Resolves a fylr_field_path expression to a string value.
 *
 * Supports:
 *   - Single dot-path:  type.field  (existing behaviour)
 *   - Concatenation:    type.field + " — " + type.other + "\n"
 *   - Conditional group: ("Label: " + type.field + "\n")
 *     → the group is omitted entirely when any field path inside resolves to empty,
 *       so labels/separators never appear without their corresponding value.
 */
function resolveBuiltinVariable(name) {
    const now = new Date();
    switch (name) {
        case 'currentyear':  return String(now.getFullYear());
        case 'currentdate':  return now.toISOString().slice(0, 10);
        default:             return '';
    }
}

async function resolveExpressionAsync(expression, sourceObj, objecttype, fylrApiUrl, accessToken, warnings) {
    if (!expression) return '';
    const tokens = tokenizeExpression(expression);
    // if (warnings) warnings.push(`DEBUG: Expression "${expression}" tokenized to: ${JSON.stringify(tokens)}`);

    async function resolvePath(token) {
        let path = token.value;
        if (path.startsWith(objecttype + '.')) path = path.slice(objecttype.length + 1);
        const raw = (await resolveFieldPathAsync(sourceObj, objecttype, path, fylrApiUrl, accessToken, warnings)) || '';
        // if (warnings) warnings.push(`DEBUG: Path token original="${token.value}" stripped="${path}" raw result=${JSON.stringify(raw)}`);
        if (token.format === 'decimal2') return formatDecimal2(raw);
        return raw;
    }

    const parts = [];
    for (const token of tokens) {
        if (token.type === 'literal') {
            parts.push(token.value);
        } else if (token.type === 'variable') {
            parts.push(resolveBuiltinVariable(token.name));
        } else if (token.type === 'path') {
            parts.push(await resolvePath(token));
        } else if (token.type === 'group') {
            const subParts = [];
            let anyEmpty = false;
            for (const sub of token.tokens) {
                if (sub.type === 'literal') {
                    subParts.push(sub.value);
                } else if (sub.type === 'variable') {
                    subParts.push(resolveBuiltinVariable(sub.name));
                } else {
                    const val = await resolvePath(sub);
                    if (!val) anyEmpty = true;
                    subParts.push(val);
                }
            }
            if (!anyEmpty) parts.push(subParts.join(''));
        }
    }
    return parts.join('');
}

/**
 * Like resolveFieldPath but handles fylr date objects ({value: "..."})
 * and fetches linked objects from the fylr API when the path goes deeper
 * than what the webhook payload includes.
 *
 * Also resolves reverse links: fylr embeds objects that link back to the current
 * object under a `_reverse_nested:<reverseType>:<objecttype>` key (mirroring how
 * nested tables are embedded under `_nested:<objecttype>__<field>`). So a plain
 * dot-path like `bestimmung.taxonname.taxonnamen.taxonnamelat.scientificName` on a
 * fungarium object works even though `bestimmung` is not a forward field.
 */
async function resolveFieldPathAsync(obj, objecttype, dotPath, fylrApiUrl, accessToken, warnings) {
    if (!dotPath || dotPath.trim() === '') return undefined;

    if (!obj || !objecttype || !obj[objecttype]) {
        // if (warnings) warnings.push(`DEBUG: resolveFieldPathAsync bail out — obj=${!!obj} objecttype="${objecttype}" obj[objecttype]=${!!(obj && obj[objecttype])}`);
        return undefined;
    }

    const parts = dotPath.split('.');
    let current = obj[objecttype];
    // if (warnings) warnings.push(`DEBUG: resolveFieldPathAsync walking "${dotPath}" on objecttype="${objecttype}", root keys: ${typeof current === 'object' ? Object.keys(current).join(',') : typeof current}`);

    for (let i = 0; i < parts.length; i++) {
        if (current === null || current === undefined) {
            // if (warnings) warnings.push(`DEBUG: resolveFieldPathAsync step ${i} ("${parts[i]}") — current is null/undefined, bailing`);
            return undefined;
        }

        // Nested tables (haustieranatomie > tierart etc.) are arrays in the API payload.
        // Take the first element so dot-path traversal can continue into it.
        if (Array.isArray(current)) {
            // if (warnings) warnings.push(`DEBUG: resolveFieldPathAsync step ${i} ("${parts[i]}") — current is array of length ${current.length}, taking [0]`);
            current = current[0];
            if (current === null || current === undefined) return undefined;
        }

        const part = parts[i];

        if (typeof current !== 'object') {
            // if (warnings) warnings.push(`DEBUG: resolveFieldPathAsync step ${i} ("${part}") — current is not an object (type=${typeof current}, value=${JSON.stringify(current)}), bailing`);
            return undefined;
        }

        // if (warnings) warnings.push(`DEBUG: resolveFieldPathAsync step ${i} ("${part}") — current keys: ${Object.keys(current).join(',')}`);

        // If current is a linked object wrapper and we're navigating into its type-keyed
        // inner object (e.g. hersteller.hersteller.name), fetch the full object first
        // because the inner object only has {_id, _version} in standard format.
        if (current._objecttype && current._system_object_id && part === current._objecttype && fylrApiUrl && accessToken) {
            const innerId = current[current._objecttype] && current[current._objecttype]._id;
            const fetchUrl = `${fylrApiUrl}/api/v1/db/${current._objecttype}/_all_fields/${innerId}?format=long`;
            // if (warnings) warnings.push(`DEBUG: resolveFieldPathAsync step ${i} — fetching linked object (type-keyed branch): GET ${fetchUrl}`);
            try {
                const resp = await httpRequest({
                    url: fetchUrl,
                    method: 'GET',
                    headers: { 'Authorization': 'Bearer ' + accessToken }
                });
                // if (warnings) warnings.push(`DEBUG: resolveFieldPathAsync linked fetch response status=${resp.statusCode} body=${resp.body.slice(0, 1000)}`);
                if (resp.statusCode === 200) {
                    const fetched = JSON.parse(resp.body);
                    const fetchedObj = Array.isArray(fetched) ? fetched[0] : ((fetched.objects || [])[0] || fetched);
                    const inner = fetchedObj && fetchedObj[current._objecttype];
                    if (inner) {
                        current = inner;
                        continue;
                    }
                } else {
                    if (warnings) warnings.push(`Linked object fetch failed: ${resp.statusCode} ${fetchUrl}`);
                }
            } catch (e) {
                if (warnings) warnings.push(`Linked object fetch error: ${e.message} ${fetchUrl}`);
            }
        }

        if (!(part in current)) {
            // if (warnings) warnings.push(`DEBUG: resolveFieldPathAsync step ${i} — "${part}" not directly in current keys`);
            // fylr stores nested table rows under _nested:<objecttype>__<fieldname>
            const nestedKey = '_nested:' + objecttype + '__' + part;
            if (nestedKey in current) {
                // if (warnings) warnings.push(`DEBUG: resolveFieldPathAsync step ${i} — found nested table key "${nestedKey}"`);
                current = current[nestedKey];
                continue;
            }

            // fylr stores reverse links (objects of type <part> that link back to
            // <objecttype>) under _reverse_nested:<part>:<objecttype>
            const reverseNestedKey = '_reverse_nested:' + part + ':' + objecttype;
            if (reverseNestedKey in current) {
                // if (warnings) warnings.push(`DEBUG: resolveFieldPathAsync step ${i} — found reverse-nested key "${reverseNestedKey}", value: ${JSON.stringify(current[reverseNestedKey]).slice(0, 1000)}`);
                current = current[reverseNestedKey];
                continue;
            }

            // If current is a linked object wrapper, fetch the full object and retry
            if (current._objecttype && current._system_object_id && fylrApiUrl && accessToken) {
                const innerId = current[current._objecttype] && current[current._objecttype]._id;
                const fetchUrl = `${fylrApiUrl}/api/v1/db/${current._objecttype}/_all_fields/${innerId}?format=long`;
                // if (warnings) warnings.push(`DEBUG: resolveFieldPathAsync step ${i} — "${part}" missing, fetching linked object (fallback branch): GET ${fetchUrl}`);
                try {
                    const resp = await httpRequest({
                        url: fetchUrl,
                        method: 'GET',
                        headers: { 'Authorization': 'Bearer ' + accessToken }
                    });
                    // if (warnings) warnings.push(`DEBUG: resolveFieldPathAsync linked fetch response status=${resp.statusCode} body=${resp.body.slice(0, 1000)}`);
                    if (resp.statusCode === 200) {
                        const fetched = JSON.parse(resp.body);
                        const fetchedObj = Array.isArray(fetched) ? fetched[0] : ((fetched.objects || [])[0] || fetched);
                        const inner = fetchedObj && fetchedObj[current._objecttype];
                        if (inner && part in inner) {
                            current = inner[part];
                            continue;
                        }
                        // if (warnings) warnings.push(`DEBUG: resolveFieldPathAsync step ${i} — fetched object did not contain "${part}". inner keys: ${inner ? Object.keys(inner).join(',') : 'n/a'}`);
                    } else {
                        if (warnings) warnings.push(`Linked object fetch failed: ${resp.statusCode} ${fetchUrl}`);
                    }
                } catch (e) {
                    if (warnings) warnings.push(`Linked object fetch error: ${e.message} ${fetchUrl}`);
                }
            }
            // if (warnings) warnings.push(`DEBUG: resolveFieldPathAsync step ${i} ("${part}") — could not resolve, returning undefined. Available keys were: ${Object.keys(current).join(',')}`);
            return undefined;
        }

        current = current[part];
    }

    if (current === null || current === undefined) return undefined;
    // Unwrap fylr date objects: { value: "2025-04-05" }
    if (typeof current === 'object' && 'value' in current) {
        // if (warnings) warnings.push(`DEBUG: resolveFieldPathAsync "${dotPath}" resolved to wrapped value object: ${JSON.stringify(current)}`);
        return current.value != null ? String(current.value) : undefined;
    }
    if (typeof current === 'object') {
        if (warnings) warnings.push(`resolveFieldPathAsync: "${dotPath}" resolved to a plain object with no "value" key — String() will produce "[object Object]". Consider extending the path one level deeper.`);
    }
    // if (warnings) warnings.push(`DEBUG: resolveFieldPathAsync "${dotPath}" resolved to final value: ${JSON.stringify(current)} (type=${typeof current})`);
    return String(current);
}

/**
 * Get a nested value from an object using a dot-separated path.
 */
function getNestedValue(obj, path) {
    if (!obj || !path) return undefined;
    const parts = path.split('.');
    let current = obj;
    for (const part of parts) {
        if (current === null || current === undefined) return undefined;
        if (typeof current === 'object' && part in current) {
            current = current[part];
        } else {
            return undefined;
        }
    }
    return current;
}

/**
 * Make an HTTP/HTTPS request using built-in Node.js modules.
 * Returns a Promise resolving to {statusCode, body}.
 */
function httpRequest({ url, method, headers, body }) {
    return new Promise((resolve, reject) => {
        const parsedURL = new URL(url);
        const client = parsedURL.protocol === 'https:' ? https : http;
        const options = {
            method: method || 'GET',
            headers: headers || {},
            timeout: 60000
        };

        const req = client.request(url, options, (res) => {
            let responseData = '';
            res.on('data', (chunk) => { responseData += chunk; });
            res.on('end', () => {
                resolve({
                    statusCode: res.statusCode,
                    body: responseData
                });
            });
            res.on('error', reject);
        });

        req.on('timeout', () => {
            req.destroy();
            reject(new Error('Request timeout'));
        });
        req.on('error', reject);

        if (body) {
            req.write(body);
        }
        req.end();
    });
}
