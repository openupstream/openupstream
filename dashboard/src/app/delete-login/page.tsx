'use client';

import { LoginDeletion } from '../../components/login-deletion';
import { Shell } from '../../components/shell';

/** `/delete-login`: deleting the signed-in person's login (decision 226). */
export default function DeleteLogin() {
    return <Shell>{(user) => <LoginDeletion key={user.id} user={user} />}</Shell>;
}
