export const guestChallenges = {
  async latest(db, phone) {
    return (
      await db.query(
        `SELECT *,expires_at<=clock_timestamp() AS expired
      FROM public.cash_guest_challenges WHERE phone=$1 ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [phone],
      )
    ).rows[0];
  },
  record(db, id, valid) {
    return db.query(
      valid
        ? 'UPDATE public.cash_guest_challenges SET consumed_at=clock_timestamp() WHERE id=$1'
        : 'UPDATE public.cash_guest_challenges SET attempts=attempts+1 WHERE id=$1',
      [id],
    );
  },
};
