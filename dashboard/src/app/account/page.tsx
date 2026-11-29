'use client';

import { AccountPage } from '../../components/account';
import { Shell } from '../../components/shell';

/** `/account`: the Account shown, its Members and its Account tokens. */
export default function Account() {
    return <Shell>{(user) => <AccountPage key={user.id} userId={user.id} />}</Shell>;
}
