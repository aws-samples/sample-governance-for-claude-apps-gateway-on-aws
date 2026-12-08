// Cognito directory overrides for the L2 layer: the user pool lists exactly the synthetic log's users, so
// /users can be checked sub-by-sub against the generator's truth. DescribeUserPool stays on the recorded fixture.
import type { AwsOverrides } from './fakeAws.js';
import { FIXED_NOW } from './settings.js';

export function cognitoFixtures(users: Array<{ sub: string; email: string }>): AwsOverrides {
  return {
    'cognito.ListUsersCommand': () => ({
      Users: users.map((u) => ({
        Username: u.sub,
        Attributes: [{ Name: 'sub', Value: u.sub }, { Name: 'email', Value: u.email }, { Name: 'email_verified', Value: 'true' }],
        UserStatus: 'CONFIRMED', Enabled: true, UserCreateDate: new Date(FIXED_NOW - 90 * 86400e3),
      })),
    }),
    'cognito.AdminListGroupsForUserCommand': () => ({ Groups: [] }),
    'cognito.ListGroupsCommand': () => ({ Groups: [] }),
  };
}
