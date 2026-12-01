'use client';

import { InvitationPage } from '../../components/invitation';
import { OpenShell } from '../../components/shell';

/** `/invitations#<token>`: where an invitation e-mail's link leads (decision 142), signed in or not. */
export default function Invitations() {
    return (
        <OpenShell>
            <InvitationPage />
        </OpenShell>
    );
}
