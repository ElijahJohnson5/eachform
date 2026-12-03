import { Form } from '@inertiajs/react';

import { FieldError, PageHeader, Section } from '@/components/common.tsx';
import { IssuedSecret } from '@/components/issued-secret.tsx';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { NativeSelect } from '@/components/ui/textarea';
import { AppLayout } from '@/layouts/app-layout.tsx';
import { plural } from '@/lib/format.ts';
import { routes } from '@/lib/routes.ts';
import type { OrgContext, Role } from '@/types/index.ts';

interface MemberView {
  id: number;
  userId: number;
  name: string;
  email: string;
  role: Role;
}

interface PendingInvitation {
  id: string;
  email: string;
  role: Role;
  expiresAt: string;
}

interface Props {
  org: OrgContext;
  members: MemberView[];
  invitations: PendingInvitation[];
  currentUserId: number;
  invited?: { email: string; link?: string };
}

const ROLES: { value: Role; description: string }[] = [
  { value: 'owner', description: 'everything, including members, environments and credentials' },
  { value: 'engineer', description: 'register contracts, push drafts, start builds' },
  { value: 'publisher', description: 'activate contracts, approve, install, disable, roll back' },
  { value: 'viewer', description: 'read only' },
];

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter((word) => word !== '')
    .slice(0, 2)
    .map((word) => word.slice(0, 1).toUpperCase())
    .join('');
}

export default function Index({ org, members, invitations, currentUserId, invited }: Props) {
  const owners = members.filter((member) => member.role === 'owner').length;
  return (
    <AppLayout org={org} title="Members" crumbs={[{ label: 'Members' }]}>
      <PageHeader
        title="Members"
        description="Roles decide what each member may do; the server enforces them on every request."
      />
      {invited?.link !== undefined && (
        <IssuedSecret
          title={`Invitation link for ${invited.email} (development: ADAPTIVE_SHOW_INVITE_LINKS)`}
          label="invitation link"
          secret={invited.link}
        />
      )}
      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_24rem]">
        <div className="grid min-w-0 gap-6">
          <Section title={plural(members.length, 'member')}>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Member</TableHead>
                  <TableHead>Role</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {members.map((member) => {
                  const lastOwner = member.role === 'owner' && owners <= 1;
                  return (
                    <TableRow key={member.id}>
                      <TableCell>
                        <span className="flex items-center gap-3">
                          <span
                            aria-hidden
                            className="flex size-8 shrink-0 items-center justify-center rounded-full bg-sunken text-xs font-bold text-graphite"
                          >
                            {initials(member.name)}
                          </span>
                          <span className="grid">
                            <span className="font-semibold">
                              {member.name}{' '}
                              {member.userId === currentUserId && (
                                <Badge variant="secondary">you</Badge>
                              )}
                            </span>
                            <span className="text-sm text-graphite">{member.email}</span>
                          </span>
                        </span>
                      </TableCell>
                      <TableCell>
                        {org.can.manageMembers ? (
                          <Form
                            action={routes.member(org.slug, member.id)}
                            method="put"
                            className="flex items-center gap-2"
                          >
                            {({ errors, processing }) => (
                              <>
                                <NativeSelect
                                  name="role"
                                  defaultValue={member.role}
                                  aria-label={`Role of ${member.name}`}
                                  className="w-32"
                                  disabled={lastOwner}
                                >
                                  {ROLES.map((role) => (
                                    <option key={role.value} value={role.value}>
                                      {role.value}
                                    </option>
                                  ))}
                                </NativeSelect>
                                <Button
                                  type="submit"
                                  size="xs"
                                  variant="outline"
                                  disabled={processing || lastOwner}
                                >
                                  Change
                                </Button>
                                <FieldError message={errors['role']} />
                              </>
                            )}
                          </Form>
                        ) : (
                          <Badge variant="outline">{member.role}</Badge>
                        )}
                      </TableCell>
                      <TableCell className="text-right">
                        {org.can.manageMembers && !lastOwner && (
                          <Form
                            action={routes.member(org.slug, member.id)}
                            method="delete"
                            onBefore={() =>
                              window.confirm(
                                `Remove ${member.name}? Their CLI tokens for ${org.name} are revoked.`,
                              )
                            }
                          >
                            {({ errors, processing }) => (
                              <>
                                <Button
                                  type="submit"
                                  size="xs"
                                  variant="destructive"
                                  disabled={processing}
                                >
                                  Remove
                                </Button>
                                <FieldError message={errors['member']} />
                              </>
                            )}
                          </Form>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
            {owners <= 1 && org.can.manageMembers && (
              <p className="text-xs text-graphite">The last owner cannot be demoted or removed.</p>
            )}
          </Section>

          {org.can.manageMembers && invitations.length > 0 && (
            <Section title={`Pending invitations (${invitations.length})`}>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Email</TableHead>
                    <TableHead>Role</TableHead>
                    <TableHead>Expires</TableHead>
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {invitations.map((invitation) => (
                    <TableRow key={invitation.id}>
                      <TableCell>{invitation.email}</TableCell>
                      <TableCell>
                        <Badge variant="outline">{invitation.role}</Badge>
                      </TableCell>
                      <TableCell>{invitation.expiresAt}</TableCell>
                      <TableCell className="text-right">
                        <Form action={routes.invitation(org.slug, invitation.id)} method="delete">
                          {({ processing }) => (
                            <Button type="submit" size="xs" variant="outline" disabled={processing}>
                              Revoke
                            </Button>
                          )}
                        </Form>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Section>
          )}
        </div>

        {org.can.manageMembers && (
          <Section
            title="Invite a member"
            description="The invitee accepts with their own account or creates one, and becomes a member only then. Links are single use and expire after 7 days."
          >
            <Form
              action={routes.members(org.slug)}
              method="post"
              className="grid gap-4"
              resetOnSuccess
            >
              {({ errors, processing }) => (
                <>
                  <div className="grid gap-1.5">
                    <Label htmlFor="member-email">Email</Label>
                    <Input id="member-email" name="email" type="email" required maxLength={255} />
                    <FieldError message={errors['email']} />
                  </div>
                  <fieldset className="grid gap-1">
                    <legend className="mb-1.5 text-sm font-semibold">Role</legend>
                    {ROLES.map((role) => (
                      <label
                        key={role.value}
                        className="grid cursor-pointer grid-cols-[auto_1fr] items-center gap-x-2.5 rounded-md border border-rule px-3 py-2 text-sm has-checked:border-ink has-checked:bg-sunken"
                      >
                        <input
                          type="radio"
                          name="role"
                          value={role.value}
                          defaultChecked={role.value === 'viewer'}
                          className="accent-ink"
                        />
                        <strong>{role.value}</strong>
                        <span className="col-start-2 text-xs text-graphite">
                          {role.description}
                        </span>
                      </label>
                    ))}
                    <FieldError message={errors['role']} />
                  </fieldset>
                  <Button type="submit" className="w-fit" disabled={processing}>
                    Send invitation
                  </Button>
                </>
              )}
            </Form>
          </Section>
        )}
      </div>
    </AppLayout>
  );
}
