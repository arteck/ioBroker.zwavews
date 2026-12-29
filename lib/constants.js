 
'use strict';

const timeKey = [
      "lastActive",
      "lastUpdate"
    ];
const noInfoDP = [
      "eventsQueue",
      "rfRegions",
      "Scene Actuator Configuration",
      "dimmingDuration",
      "paramInformation",
    ];
const mixedType  = [
        "interviewStage",
        "overrideState"     
    ];
const RGB = [];

const api_schema = 50;

// RemoveNodeReason aus zwave-js: Replaced (3) und ProxyReplaced (4) – die Knotennummer bleibt vergeben
const nodeReplacedReasons = [3, 4];

// Name (oder Beschreibung) eines Geräts, das das Netz verlassen hat
const removedNodeText = 'Node is Deleted';

// DPs die propertyKey haben und aufgelösst werden sollen
// Format: { "commandClassName": ["propertyName", ...] }
const MEANINGFUL_PROPERTY_KEYS = {
    "Color Switch": ["currentColor", "targetColor"],
    "Central Scene": ["scene"],
    Notification: ["*"],
    "Thermostat Setpoint": ["*"],
    "User Code": ["*"],
    "Manufacturer Proprietary": ["*"]
};

module.exports = {
    timeKey,
    noInfoDP,
    mixedType,
    RGB,
    api_schema,
    nodeReplacedReasons,
    removedNodeText,
    MEANINGFUL_PROPERTY_KEYS
};
