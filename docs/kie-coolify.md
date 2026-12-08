# Team Studio on Coolify

Team Studio is the hosted Kie.ai mode of Open Generative AI. Users register with an invitation code, sign in with their own credentials and connect their own Kie.ai API key. Nano Banana 2 and Kling 2.6 support text prompts and optional reference images. Each account has private generation history and pays for its own usage.

## Deploy to Hetzner

1. Point an HTTPS subdomain at your Coolify server. Add a Git-based **Docker Compose** application linked to this fork and select the branch that contains Team Studio.
2. Set the Compose location to `/docker-compose.coolify.yml`. Enable **Git Submodules** in the application's Advanced settings. The Docker build uses the repository's three pinned submodules.
3. Assign your HTTPS domain to the `studio` service on internal port **3000**. The Compose file leaves the port behind Coolify's proxy.
4. Set the following runtime values in Coolify and deploy. Never commit the values or attach them to a build.

| Variable | Value |
| --- | --- |
| `STUDIO_ORIGIN` | The public origin, e.g. `https://studio.example.com`, with no trailing slash. |
| `STUDIO_ENCRYPTION_KEY` | Generate once with `openssl rand -hex 32`. Back it up separately from the database and reuse it on redeploys. |
| `STUDIO_INVITE_CODE` | Generate with `openssl rand -hex 24` and share it privately with the people you invite. Set it to an empty value to close registration. Existing users can still sign in. |

5. Open the domain and create an account with your invite code. In **API key**, connect a key from [Kie.ai](https://kie.ai/api-key). The app checks the key using the credit endpoint. Generate a small image to verify end-to-end provider access.

The deployment uses one app replica and one persistent SQLite volume. The built-in health check hits `/api/team-studio/health` and does not contact Kie.ai. The existing local and MuAPI entry points still run in deployments with `KIE_STUDIO_ONLY` unset.

## Data and operation

- Back up the `studio-data` volume and the encryption key. Use a consistent SQLite backup, such as a volume snapshot with the app stopped. Accounts, sessions, encrypted keys and job metadata live in this volume. Restore both the volume and the original encryption key together.
- Kie.ai supplies the result URLs and keeps generated media for 14 days. Users can save the original files using **Open file**. Job history shows the most recent 50 entries per user. A key change pauses pending tasks created with the earlier key until that key is reconnected.
- The invite code is a shared enrollment secret for a known group. Rotate it or close registration after onboarding. The app does not send email or offer self-service password recovery.
- Users can replace or disconnect their own provider key. There is no shared provider key or operator billing fallback. Provider calls are made server-side with the signed-in user's key.
- Keep one app replica per SQLite volume. Long-running jobs stay with Kie.ai and are checked when the user returns. The deployment does not require a public webhook.
