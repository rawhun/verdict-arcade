# Verdict Arcade

An interactive decision court with two advocates, three jurors and a chief justice. Hear the arguments, enter your own evidence and inspect the ruling. Case records stay in this browser on this computer.

## Start the website

On macOS, double-click **Start Verdict Arcade.command**. It opens the website in your default browser. Keep the Terminal window open while using the court.

From a terminal with Python 3.9 or newer, run this command inside the courtroom folder.

```sh
python3 -B server.py --open
```

Open [Verdict Arcade](http://localhost:8765/). Use Ctrl-C in the server terminal to stop it. Use `--port 8766` to select another port. The server listens on the local loopback interface. Python's standard library is the only runtime dependency.

## Try the first hearing

1. Open the TypeScript demo and compare Nova’s and Rex’s opening statements.
2. Select **Verdict** to see the initial vote and suggested next step.
3. Select **Add your input** and enter “We need a disposable prototype for a hackathon tomorrow.”
4. Read the updated rebuttals, then reveal the verdict again. The deadline changes how the demo jury votes.

**Start a case** connects your model provider, discovers suitable models and assigns the six seats. You can enter a question during setup to start the hearing as soon as the panel is ready. **Case archive** reopens hearings at the round where you left them. The demo uses authored briefs for several engineering tradeoffs, plus a general decision exercise for other topics.

## Connect a model provider

1. Choose **Start a case**. Enter the provider’s API base URL. For example, a local OpenAI-compatible server might use `http://127.0.0.1:1234/v1`. Include any provider-specific path prefix. For a hosted service, use its HTTPS API address from its developer dashboard.
2. Choose authentication. For key-based access, enter a key issued by the same provider. The local server holds it in memory for this session. See the Vercel section below for hosted key storage.
3. Enter your question and start the hearing. The court fetches the model catalog and suggests a panel for the two lawyers, three jurors and chief justice. You can also connect first and review or change the assignments before you file.

| Authentication | What the provider receives |
| --- | --- |
| Bearer token | An `Authorization: Bearer …` header. Choose this when the provider’s examples use Bearer authentication. |
| Static API-key header | Your key in the named header, such as `x-api-key` or `api-key`. Use the header name in your provider’s documentation. |
| IP allowlist | Requests use the server’s outbound IP without a credential header. On localhost, allow your network’s IP. On Vercel, use the deployment’s static outbound addresses if configured. If your provider also requires a key, allow the addresses there and select a key-based method here. |

Model discovery requires a compatible `/models` endpoint. The app can talk to compatible Chat Completions, Responses and Messages endpoints. Some services expose only a proprietary API or website, which requires a compatible gateway before it can be connected. The AgentRouter preset includes its [token console](https://agentrouter.org/console/token). Other providers issue keys through their own developer dashboards.

Free-only mode uses the provider’s reported pricing. When the catalog contains only paid models or omits pricing, the app keeps your question and lets you explicitly allow those routes. A catalog listing verifies availability for selection. It does not verify an account balance. Each live run sends the question and any submitted evidence to the connected provider.

Automatic assignment considers the roles, model family, size and diversity among eligible text models. A single suitable model can serve multiple seats in separate calls. **Model settings** lets you change the connection or override the suggested assignments.

Existing AgentRouter setups can use `AGENTROUTER_API_KEY` in the server environment. For keys issued by the enterprise gateway, use `AGENTROUTER_BASE_URL=https://co.agentrouter.org`. The local demo and browser archive are available without a provider.

## Deploy to Vercel

Import the repository into Vercel with the repository root as the Root Directory and the **Other** framework preset. Leave the build and install commands at their defaults. The project serves `public/` and routes API requests to `api/index.py`. The demo works without a model provider.

**Default sessions** work without environment variables. A visitor enters their own provider key. The page keeps it in memory in that tab and sends it to the server over HTTPS for model discovery and live hearings. Reloading the page or disconnecting clears the key. The case archive in browser storage excludes the key. The hosted handler ignores local AgentRouter environment credentials and accepts only public HTTPS provider URLs.

**Optional persistent sessions** use an encrypted, HTTP-only cookie for up to 12 hours. To enable them, set `VERDICT_SESSION_SECRET` in the Vercel project settings and redeploy. Generate a random secret locally with this command.

```sh
python3 -c "import secrets; print(secrets.token_urlsafe(32))"
```

Keep this value out of Git. Rotating it invalidates existing cookies. Visitors can reconnect through **Model settings**.

Push changes to the connected GitHub branch. Check that `/api/status` returns JSON with `hosted` set to true, then open the TypeScript demo and submit evidence. The local `python3 server.py` workflow is independent of this function.

For local tests of the hosted adapter, install `requirements.txt` in a virtual environment and run `python3 -B -m unittest discover -s tests -v`. The provider tests use simulated responses.

## How the live court works

The lawyers generate their openings in parallel. Each lawyer then sees both openings and writes a rebuttal. Three jurors independently read that record through the lenses of evidence, feasibility and impact. The chief receives the speeches and ballots, explains the majority decision and proposes one action to test it. Statements and ballots stream to the screen as they arrive.

A full hearing uses eight inference calls over four stages. Entering evidence reconsiders the case with the new material and generates a fresh hearing. An interrupted provider response displays an error and keeps the draft available for a manual retry.

The court asks for short statements in plain text. It can join a list of sentences or text blocks and keep a complete statement up to 4,000 characters. These adjustments run locally in the server code and make no extra provider calls. Each juror must still cast a single vote for defense or opposition.

## Edit the prototype

| File | Purpose |
| --- | --- |
| `public/index.html` and `public/styles.css` | Page structure, responsive layouts and visual design |
| `public/app.js` | Round navigation, filing, evidence, streaming, settings and the browser archive |
| `public/assets/` | Original arcade character art and gavel icon |
| `agentrouter.py` | Provider URLs and authentication, catalog discovery, pricing, role assignments and live inference |
| `engine.py` | Local briefs, ballots and shared case validation |
| `server.py` | Local HTTP server, static files and API endpoints |
| `api/index.py` and `vercel.json` | Hosted API routing, browser sessions and provider settings |

Refresh the browser after editing the frontend. Restart the server after editing Python. The bundled Inter font license is in `public/fonts/LICENSE-Inter.txt`.
