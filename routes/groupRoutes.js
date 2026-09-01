// routes/groupRoutes.js
const express = require('express');
const router = express.Router();
const {
  createGroup,
  listGroups,
  getGroupDashboard,
  joinGroup,
  listPendingMembers,
  updateMemberStatus,
} = require('../controllers/groupController');
const { verifyToken } = require('../middleware/auth');
const { loadGroupVault, requireGroupMember, requireGroupAdmin } = require('../middleware/group');

router.post('/', verifyToken, createGroup);
router.get('/', verifyToken, listGroups);
router.get('/:id', verifyToken, loadGroupVault, requireGroupMember, getGroupDashboard);
router.post('/:id/join', verifyToken, loadGroupVault, joinGroup);
router.get('/:id/members/pending', verifyToken, loadGroupVault, requireGroupAdmin, listPendingMembers);
router.patch('/:id/members/:userId/status', verifyToken, loadGroupVault, requireGroupAdmin, updateMemberStatus);

module.exports = router;
