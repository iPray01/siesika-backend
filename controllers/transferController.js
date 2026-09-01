const db = require('../config/db');
const { isValidAmount, MAX_TRANSACTION_AMOUNT } = require('../utils/validators');
const { readIdempotencyKey, findByIdempotencyKey, isIdempotencyConflict } = require('../utils/idempotency');

const replayResponse = (tx) => ({
  success: true,
  message: 'Duplicate request — returning the original result for this Idempotency-Key.',
  replayed: true,
  data: { id: tx.id, amount: tx.amount, created_at: tx.created_at },
});

/**
 * Move balance from the caller's Personal Susu vault into a Group Syndicate they
 * actively belong to. Entirely inside Postgres — zero gateway fee, no MoMo call.
 * POST /api/v1/transfers/internal
 */
const internalTransfer = async (req, res) => {
  try {
    const userId = req.user.id;
    const { group_vault_id, amount } = req.body;

    if (!group_vault_id) {
      return res.status(400).json({ success: false, message: 'group_vault_id is required.' });
    }
    if (!isValidAmount(amount)) {
      return res.status(400).json({ success: false, message: `A transfer amount between 0 and ${MAX_TRANSACTION_AMOUNT} is required.` });
    }
    const transferAmount = Math.round(Number(amount) * 100) / 100;

    const { key: idempotencyKey, error: idempotencyError } = readIdempotencyKey(req);
    if (idempotencyError) {
      return res.status(400).json({ success: false, message: idempotencyError });
    }
    if (idempotencyKey) {
      const existing = await findByIdempotencyKey(userId, idempotencyKey);
      if (existing.rows.length > 0) {
        return res.status(200).json(replayResponse(existing.rows[0]));
      }
    }

    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');

      const sourceResult = await client.query(
        `SELECT v.id AS vault_id, vm.contributed_amount AS balance
         FROM vaults v
         JOIN vault_members vm ON vm.vault_id = v.id AND vm.user_id = $1
         WHERE v.created_by = $1 AND v.v_type = 'personal'
         FOR UPDATE OF vm`,
        [userId]
      );

      if (sourceResult.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ success: false, message: 'No personal vault found.' });
      }
      const source = sourceResult.rows[0];

      if (transferAmount > Number(source.balance)) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: 'Transfer exceeds available personal vault balance.' });
      }

      const destResult = await client.query(
        `SELECT v.id AS vault_id
         FROM vaults v
         JOIN vault_members vm ON vm.vault_id = v.id AND vm.user_id = $2
         WHERE v.id = $1 AND v.v_type = 'group' AND vm.status = 'active'
         FOR UPDATE OF vm`,
        [group_vault_id, userId]
      );

      if (destResult.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(403).json({ success: false, message: 'You are not an active member of that group.' });
      }
      const destination = destResult.rows[0];

      await client.query(
        `UPDATE vault_members SET contributed_amount = contributed_amount - $1
         WHERE vault_id = $2 AND user_id = $3`,
        [transferAmount, source.vault_id, userId]
      );
      await client.query(
        `UPDATE vault_members SET contributed_amount = contributed_amount + $1
         WHERE vault_id = $2 AND user_id = $3`,
        [transferAmount, destination.vault_id, userId]
      );

      let txResult;
      try {
        txResult = await client.query(
          `INSERT INTO transactions (user_id, source_vault_id, destination_vault_id, amount, gateway_fee, tx_type, status, idempotency_key)
           VALUES ($1, $2, $3, $4, 0, 'internal_transfer', 'success', $5)
           RETURNING id, amount, created_at`,
          [userId, source.vault_id, destination.vault_id, transferAmount, idempotencyKey]
        );
      } catch (insertError) {
        if (isIdempotencyConflict(insertError)) {
          // Lost a race against a concurrent request with the same key — undo both balance
          // moves this attempt made and defer to whichever request actually persisted.
          await client.query('ROLLBACK');
          const existing = await findByIdempotencyKey(userId, idempotencyKey);
          return res.status(200).json(replayResponse(existing.rows[0]));
        }
        throw insertError;
      }

      await client.query('COMMIT');

      return res.status(200).json({
        success: true,
        message: 'Transfer complete.',
        data: txResult.rows[0],
      });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (error) {
    req.log.error({ err: error }, 'Internal Transfer Error');
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};

module.exports = { internalTransfer };
