const express = require('express');
const bodyParser = require('body-parser');
const crypto = require('crypto');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const schema = require('./schema');
const redis = require('redis');

const app = express();
app.use(bodyParser.json());

const ajv = new Ajv({ allErrors: true});
addFormats(ajv);
const validate = ajv.compile(schema);

const db = redis.createClient();
db.on('error', (err) => {
    console.error('Redis error:', err);
});
db.connect();

function generateETag(obj) {
    return crypto.createHash('md5').update(JSON.stringify(obj)).digest('hex');
}

// Helper function to store nested objects recursively
async function storeNestedObjects(obj) {
    if (!obj || typeof obj !== 'object') return;
    
    if (obj.objectId) {
        const etag = generateETag(obj);
        await db.set(obj.objectId, JSON.stringify({data: obj, etag}));
    }
    
    for (const key in obj) {
        if (typeof obj[key] === 'object' && obj[key] !== null) {
            if (Array.isArray(obj[key])) {
                for (const item of obj[key]) {
                    await storeNestedObjects(item);
                }
            } else {
                await storeNestedObjects(obj[key]);
            }
        }
    }
}

// Helper function to delete nested objects recursively
async function deleteNestedObjects(obj) {
    if (!obj || typeof obj !== 'object') return;
    
    if (obj.objectId) {
        await db.del(obj.objectId);
    }
    
    for (const key in obj) {
        if (typeof obj[key] === 'object' && obj[key] !== null) {
            if (Array.isArray(obj[key])) {
                for (const item of obj[key]) {
                    await deleteNestedObjects(item);
                }
            } else {
                await deleteNestedObjects(obj[key]);
            }
        }
    }
}

app.get('/health', async (req, res) => {
    try {
        await db.ping();
        
        res.status(200).json({
            status: "OK",
            timestamp: new Date().toISOString(),
            services: {
                api: "healthy",
                redis: "connected"
            }
        });
    } catch (error) {
        res.status(503).json({
            status: "ERROR",
            timestamp: new Date().toISOString(),
            services: {
                api: "healthy",
                redis: "disconnected"
            },
            error: error.message
        });
    }
});

//CREATE
app.post('/api/v/data', async (req, res) => {
    const data = req.body;

    if(!validate(data)){
        return res.status(400).json({
            error: "Validation fail",
            details: validate.errors
        });
    }

    const objectId = data.objectId;
    
    const present = await db.exists(objectId);
    if(present){
        return res.status(409).json({error: "ID already exists"});
    }

    const etag = generateETag(data);
    await storeNestedObjects(data);

    res.status(201)
        .location(`/api/v/data/${objectId}`)
        .set('ETag', etag)
        .json({
            objectId: objectId, 
            status: "created",
            etag: etag
        });
}); 

//GET
app.get('/api/v/data/:id', async (req, res) => {
    const objectId = req.params.id;
    const ifNoneMatch = req.headers['if-none-match'];
    const ifMatch = req.headers['if-match'];

    const entStr = await db.get(objectId);
    if(!entStr) {
        return res.status(404).json({error: "Not Found"});
    }
    
    const stored = JSON.parse(entStr);
    
    // Handle If-None-Match (standard for GET - returns 304 if match)
    if (ifNoneMatch) {
        if (ifNoneMatch === stored.etag) {
            return res.status(304).end();
        }
        return res.status(200).set('ETag', stored.etag).json(stored.data);
    }

    // Handle If-Match (returns 412 if no match)
    if (ifMatch) {
        if (ifMatch !== stored.etag) {
            return res.status(412).json({
                error: "Precondition Failed",
                message: "ETag does not match"
            });
        }
        return res.status(200).set('ETag', stored.etag).json(stored.data);
    }

    // No conditional headers - return data with current ETag
    res.status(200).set('ETag', stored.etag).json(stored.data);
});

//DELETE
app.delete('/api/v/data/:id', async (req, res) => {
    const objectId = req.params.id;
    const clientETag = req.headers['if-match'] || req.headers['if-none-match'];

    const entStr = await db.get(objectId);
    if(!entStr) {
        return res.status(404).json({error: "Not Found"});
    }

    const stored = JSON.parse(entStr);

    if(!clientETag) {
        return res.status(428).json({
            error: "Precondition Required",
            message: "ETag is required for DELETE operation"
        });
    }

    if(clientETag !== stored.etag) {
        return res.status(412).json({
            error: "Precondition Failed",
            message: "ETag does not match"
        });
    }

    const data = stored.data;
    await deleteNestedObjects(data);

    res.status(204).end();
});

app.listen(3000, () => {
    console.log('API running at http://localhost:3000');
});