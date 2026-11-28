'use client';

import { PlatformPage } from '../../components/platform';
import { Shell } from '../../components/shell';

/** `/platform`: the platform's own Project, read-only, for madAuth's admins (decision 164). */
export default function Platform() {
    return <Shell>{(user) => <PlatformPage key={user.id} />}</Shell>;
}
