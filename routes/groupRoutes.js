// routes/groupRoutes.js
const express = require('express');
const router = express.Router();
const {
  createGroup,
  listGroups,
  discoverGroups,
  getGroupDashboard,
  updateGroup,
  updateMemberTarget,
  joinGroup,
  listPendingMembers,
  updateMemberStatus,
} = require('../controllers/groupController');
const { verifyToken } = require('../middleware/auth');
const { loadGroupVault, requireGroupMember, requireGroupAdmin, requireGroupOwner } = require('../middleware/group');

router.post('/', verifyToken, createGroup);
router.get('/', verifyToken, listGroups);
// Must be registered before /:id — otherwise Express would treat "discover" as an :id value.
router.get('/discover', verifyToken, discoverGroups);
router.get('/:id', verifyToken, loadGroupVault, requireGroupMember, getGroupDashboard);
router.patch('/:id', verifyToken, loadGroupVault, requireGroupOwner, updateGroup);
router.patch('/:id/target', verifyToken, loadGroupVault, requireGroupMember, updateMemberTarget);
router.post('/:id/join', verifyToken, loadGroupVault, joinGroup);
router.get('/:id/members/pending', verifyToken, loadGroupVault, requireGroupAdmin, listPendingMembers);
router.patch('/:id/members/:userId/status', verifyToken, loadGroupVault, requireGroupAdmin, updateMemberStatus);

module.exports = router;
