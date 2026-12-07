// server.js
const express = require('express');
const bodyParser = require('body-parser');
const crypto = require('crypto');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const schema = require('./schema'); // keep your schema
const redis = require('redis');
const jwt = require('jsonwebtoken');
const jwksClient = require('jwks-rsa'); // to fetch Google public keys
require('dotenv').config();

const app = express();
app.use(bodyParser.json());

/* ---------- AJV ---------- */
const ajv = new Ajv({ allErrors: true, strict: false });
addFormats(ajv);
const validate = ajv.compile(schema);

/* ---------- Redis ---------- */
const db = redis.createClient();
db.on('error', (err) => {
    console.error('Redis error:', err);
});
(async () => { await db.connect(); })();

/* ---------- Utilities ---------- */
function generateETag(obj) {
    return crypto.createHash('md5').update(JSON.stringify(obj)).digest('hex');
}

function isObject(val) {
    return val && typeof val === 'object' && !Array.isArray(val);
}

// deep merge: source merged into target (mutates target)
function deepMerge(target, source) {
    if (!isObject(target) || !isObject(source)) return source;
    for (const key of Object.keys(source)) {
        const srcVal = source[key];
        const tgtVal = target[key];
        if (isObject(srcVal)) {
            if (!isObject(tgtVal)) target[key] = {};
            deepMerge(target[key], srcVal);
        } else if (Array.isArray(srcVal)) {
            // Replace array entirely for simplicity (could be made smarter)
            target[key] = srcVal.slice();
        } else {
            target[key] = srcVal;
        }
    }
    return target;
}

/* Recursively store nested objects under their objectId keys */
async function storeNestedObjects(obj) {
    if (!obj || typeof obj !== 'object') return;
    if (obj.objectId) {
        const etag = generateETag(obj);
        await db.set(obj.objectId, JSON.stringify({ data: obj, etag }));
    }
    for (const key in obj) {
        const v = obj[key];
        if (v && typeof v === 'object') {
            if (Array.isArray(v)) {
                for (const item of v) await storeNestedObjects(item);
            } else {
                await storeNestedObjects(v);
            }
        }
    }
}

/* Recursively delete nested objects under their objectId keys */
async function deleteNestedObjects(obj) {
    if (!obj || typeof obj !== 'object') return;
    if (obj.objectId) {
        await db.del(obj.objectId);
    }
    for (const key in obj) {
        const v = obj[key];
        if (v && typeof v === 'object') {
            if (Array.isArray(v)) {
                for (const item of v) await deleteNestedObjects(item);
            } else {
                await deleteNestedObjects(v);
            }
        }
    }
}

/* ---------- Google RS256 JWT validation middleware ---------- */
/*
Env:
  - GOOGLE_CLIENT_ID     (expected audience)
  - GOOGLE_ISSUER        (optional; default to https://accounts.google.com)
*/
const GOOGLE_ISSUER = process.env.GOOGLE_ISSUER || 'https://accounts.google.com';
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || ''; // must be set in .env

const jwksUri = 'https://www.googleapis.com/oauth2/v3/certs';
const client = jwksClient({
    jwksUri,
    timeout: 30000
});

function getKey(header, callback) {
    client.getSigningKey(header.kid, (err, key) => {
        if (err) return callback(err);
        const signingKey = key.getPublicKey();
        callback(null, signingKey);
    });
}

async function verifyGoogleJwt(token) {
    return new Promise((resolve, reject) => {
        jwt.verify(
            token,
            getKey,
            {
                algorithms: ['RS256'],
                issuer: GOOGLE_ISSUER,
                audience: GOOGLE_CLIENT_ID || undefined
            },
            (err, decoded) => {
                if (err) return reject(err);
                resolve(decoded);
            }
        );
    });
}

async function requireAuth(req, res, next) {
    const auth = req.headers['authorization'];
    if (!auth || !auth.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Missing or invalid Authorization header' });
    }
    const token = auth.slice('Bearer '.length);
    try {
        const decoded = await verifyGoogleJwt(token);
        // attach token payload if needed
        req.user = decoded;
        next();
    } catch (err) {
        console.error('JWT verification failed', err.message || err);
        return res.status(401).json({ error: 'Invalid token', details: err.message });
    }
}

/* ---------- Health ---------- */
app.get('/health', async (req, res) => {
    try {
        await db.ping();
        res.status(200).json({
            status: "OK",
            timestamp: new Date().toISOString(),
            services: { api: "healthy", redis: "connected" }
        });
    } catch (error) {
        res.status(503).json({
            status: "ERROR",
            timestamp: new Date().toISOString(),
            services: { api: "healthy", redis: "disconnected" },
            error: error.message
        });
    }
});

/* ---------- CREATE (POST) ---------- */
app.post('/api/v/data', requireAuth, async (req, res) => {
    const data = req.body;

    if (!validate(data)) {
        return res.status(400).json({ error: "Validation fail", details: validate.errors });
    }

    if (!data.objectId) return res.status(400).json({ error: "objectId required" });

    const objectId = data.objectId;

    const present = await db.exists(objectId);
    if (present) {
        return res.status(409).json({ error: "ID already exists" });
    }

    const etag = generateETag(data);
    await storeNestedObjects(data);

    res.status(201)
        .location(`/api/v/data/${objectId}`)
        .set('ETag', etag)
        .json({ objectId, status: "created", etag });
});

/* ---------- READ (GET) ---------- */
app.get('/api/v/data/:id', requireAuth, async (req, res) => {
    const objectId = req.params.id;
    const ifNoneMatch = req.headers['if-none-match'];
    const ifMatch = req.headers['if-match'];

    const entStr = await db.get(objectId);
    if (!entStr) return res.status(404).json({ error: "Not Found" });

    const stored = JSON.parse(entStr); // { data, etag }

    // If-None-Match semantics (GET)
    if (ifNoneMatch) {
        if (ifNoneMatch === stored.etag) return res.status(304).end();
        return res.status(200).set('ETag', stored.etag).json(stored.data);
    }

    // If-Match semantics
    if (ifMatch) {
        if (ifMatch !== stored.etag) {
            return res.status(412).json({ error: "Precondition Failed", message: "ETag does not match" });
        }
        return res.status(200).set('ETag', stored.etag).json(stored.data);
    }

    // No conditional headers
    res.status(200).set('ETag', stored.etag).json(stored.data);
});

/* ---------- REPLACE (PUT) ---------- */
/* Replace entire resource at ID. Requires If-Match for concurrency safety. */
app.put('/api/v/data/:id', requireAuth, async (req, res) => {
    const objectId = req.params.id;
    const ifMatch = req.headers['if-match'];
    const newBody = req.body;

    if (!validate(newBody)) {
        return res.status(400).json({ error: "Validation fail", details: validate.errors });
    }
    if (!newBody.objectId || newBody.objectId !== objectId) {
        return res.status(400).json({ error: "objectId must match URL id" });
    }

    const entStr = await db.get(objectId);
    if (!entStr) return res.status(404).json({ error: "Not Found" });

    const stored = JSON.parse(entStr);
    if (!ifMatch) {
        return res.status(428).json({ error: "Precondition Required", message: "ETag is required for PUT" });
    }
    if (ifMatch !== stored.etag) {
        return res.status(412).json({ error: "Precondition Failed", message: "ETag does not match" });
    }

    // remove any nested entries from old doc that won't be present in new doc
    await deleteNestedObjects(stored.data);
    // store new doc and nested objects
    await storeNestedObjects(newBody);
    const newEtag = generateETag(newBody);

    res.status(200).set('ETag', newEtag).json({ objectId, status: "replaced", etag: newEtag });
});

/* ---------- MERGE (PATCH) ---------- */
/* Merge partial body into existing resource. Conditional write via If-Match optional.
   If If-Match is present, it must match current etag. If not present we still allow patch (but can be made mandatory).
*/
app.patch('/api/v/data/:id', requireAuth, async (req, res) => {
    const objectId = req.params.id;
    const clientIfMatch = req.headers['if-match'];
    const patchBody = req.body;

    const entStr = await db.get(objectId);
    if (!entStr) return res.status(404).json({ error: "Not Found" });

    const stored = JSON.parse(entStr);

    // If the client supplied If-Match, enforce it
    if (clientIfMatch && clientIfMatch !== stored.etag) {
        return res.status(412).json({ error: "Precondition Failed", message: "ETag does not match" });
    }

    // perform deep merge
    const merged = JSON.parse(JSON.stringify(stored.data)); // clone
    deepMerge(merged, patchBody);

    // validate merged document against schema
    if (!validate(merged)) {
        return res.status(400).json({ error: "Validation fail after merge", details: validate.errors });
    }

    // Recompute: delete nested entries from old doc and store nested objects for merged
    await deleteNestedObjects(stored.data);
    await storeNestedObjects(merged);

    const newEtag = generateETag(merged);

    res.status(200).set('ETag', newEtag).json({ objectId, status: "updated", etag: newEtag, data: merged });
});

/* ---------- DELETE ---------- */
app.delete('/api/v/data/:id', requireAuth, async (req, res) => {
    const objectId = req.params.id;
    const clientETag = req.headers['if-match'] || req.headers['if-none-match'];

    const entStr = await db.get(objectId);
    if (!entStr) return res.status(404).json({ error: "Not Found" });

    const stored = JSON.parse(entStr);

    if (!clientETag) {
        return res.status(428).json({ error: "Precondition Required", message: "ETag is required for DELETE operation" });
    }

    if (clientETag !== stored.etag) {
        return res.status(412).json({ error: "Precondition Failed", message: "ETag does not match" });
    }

    const data = stored.data;
    await deleteNestedObjects(data);

    res.status(204).end();
});

/* ---------- LIST (simple example) ---------- */
/* Return list of keys (careful in production) */
app.get('/api/v/data', requireAuth, async (req, res) => {
    // NOTE: For a demo only. SCAN in production with pagination.
    const keys = await db.keys('*');
    const items = [];
    for (const key of keys) {
        const ent = await db.get(key);
        if (!ent) continue;
        const parsed = JSON.parse(ent);
        items.push({ objectId: key, etag: parsed.etag, data: parsed.data });
    }
    res.json({ count: items.length, items });
});

/* ---------- Start ---------- */
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`API running at http://localhost:${PORT}`);
});
