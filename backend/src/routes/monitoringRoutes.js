const express = require('express');
// Replaced in T-102 with authenticated poll-now route.

const router = express.Router();

// Example: Get global monitoring status (not yet implemented in controller)
// router.get('/status', protect, getGlobalMonitoringStatus);

module.exports = router;
