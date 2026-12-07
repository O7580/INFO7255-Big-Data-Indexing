module.exports = {
    type: "object",
    properties: {
      planCostShares: {
        type: "object",
        properties: {
          deductible: { type: "number" },
          copay: { type: "number" },
          _org: { type: "string", minLength: 1 },
          objectId: { type: "string", minLength: 1 },
          objectType: { type: "string", enum: ["membercostshare"] }
        },
        required: ["deductible", "copay", "_org", "objectId", "objectType"]
      },
      linkedPlanServices: {
        type: "array",
        items: {
          type: "object",
          properties: {
            linkedService: {
              type: "object",
              properties: {
                _org: { type: "string", minLength: 1 },
                objectId: { type: "string", minLength: 1 },
                objectType: { type: "string", enum: ["service"] },
                name: { type: "string", minLength: 1 }
              },
              required: ["_org", "objectId", "objectType", "name"]
            },
            planserviceCostShares: {
              type: "object",
              properties: {
                deductible: { type: "number" },
                copay: { type: "number" },
                _org: { type: "string", minLength: 1 },
                objectId: { type: "string", minLength: 1 },
                objectType: { type: "string", enum: ["membercostshare"] }
              },
              required: ["deductible", "copay", "_org", "objectId", "objectType"]
            },
            _org: { type: "string", minLength: 1 },
            objectId: { type: "string", minLength: 1 },
            objectType: { type: "string", enum: ["planservice"] }
          },
          required: ["linkedService", "planserviceCostShares", "_org", "objectId", "objectType"]
        }
      },
      _org: { type: "string", minLength: 1 },
      objectId: { type: "string", minLength: 1 },
      objectType: { type: "string", enum: ["plan"] },
      planType: { type: "string", enum: ["inNetwork", "outOfNetwork"] },
      creationDate: { type: "string", minLength: 1 }
    },
    required: ["planCostShares", "linkedPlanServices", "_org", "objectId", "objectType", "planType", "creationDate"]
};