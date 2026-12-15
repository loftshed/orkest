# Direct API routing

Use `ork api` for one text request or one usage report. No worker, fallback model, scheduled poll or automatic credential lookup is added to the existing harness routes. The command reads its own provider credential from the environment only when invoked. It never reads Keychain, browser sessions or harness login files. Kiro usage uses the existing local CLI account probe.

## Inspect a route offline

```sh
ork api routes
ork api call openai --model "$MODEL_ID" --dry-run
ork api usage gemini --project "$PROJECT_ID" --dry-run
```

A preview checks the model syntax and repository policy. It prints the endpoint and required credential name. It does not read stdin, validate account access, verify the model against a remote catalog or make a request.

## Send a prompt

Only run the following command when the user authorizes metered API use. Provide an exact API model ID. Standard input carries the prompt, including any trailing newline.

```sh
ork api call anthropic --model "$MODEL_ID" --allow-credits < prompt.txt
```

An unambiguous model ID can select its native provider when the provider argument is omitted. Orkest uses its family rules for GPT, Claude and Gemini. OpenRouter accepts vendor/model IDs for supported open-weight families. It rejects hosted GPT, Claude and Gemini routes. Use API model IDs directly, since subscription aliases and effort suffixes may differ. No request is retried or sent to a second provider. Check the returned finish status for truncation and the observed model when supplied.

The command checks the corresponding harness policy in the current directory and applies the `api` tag and `<provider>-api` account ID. Setting `credits.allow` to false in the Orkest config blocks paid calls even with the flag. Existing subscription quotas and manual wallet readings are separate from these API accounts.

| Provider     | Request                                                                                     | Environment          | Usage report                                                                                                                                                                     |
| ------------ | ------------------------------------------------------------------------------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openai`     | [Responses](https://developers.openai.com/api/reference/resources/responses/methods/create) | `OPENAI_API_KEY`     | [Organization completions](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/completions) with `OPENAI_ADMIN_KEY` |
| `anthropic`  | [Messages](https://platform.claude.com/docs/en/api/messages/create)                         | `ANTHROPIC_API_KEY`  | [Organization usage analytics](https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api) with `ANTHROPIC_ADMIN_KEY`                                            |
| `gemini`     | [Generate content](https://ai.google.dev/api/generate-content)                              | `GEMINI_API_KEY`     | [Cloud Monitoring](https://docs.cloud.google.com/monitoring/api/ref_v3/rest/v3/projects.timeSeries/list) with `GOOGLE_OAUTH_ACCESS_TOKEN` and `--project ID`                     |
| `openrouter` | [Chat completions](https://learn.openrouter.ai/courses/first-request/make-a-request)        | `OPENROUTER_API_KEY` | [Current key](https://openrouter.ai/docs/api/api-reference/api-keys/get-current-key) with the same key                                                                           |
| `kiro`       | [Crew Responses](https://kiro.dev/docs/crew/api/) on the default loopback gateway           | `CREW_TOKEN`         | Current CLI account via Monitor's existing ACP usage probe                                                                                                                       |

Kiro requires an explicit `kiro` provider and both `--allow-agent` and `--allow-credits`. Its model ID selects a Crew agent or Bot. That agent can use tools and store turns. The gateway must already be running. Its account can differ from the CLI account. Orkest never starts the gateway or issues a token.

## Read usage

```sh
ork api usage openai
ork api usage anthropic
ork api usage gemini --project "$PROJECT_ID"
ork api usage openrouter
ork api usage kiro
```

Each command prints JSON. OpenAI and Anthropic report organization requests and tokens over the previous 24 hours. Anthropic input includes cached tokens. Gemini reports project requests for the Generative Language API over that period, including non-generation methods. Monitoring can lag. OpenRouter reports cumulative USD spend for the key. Kiro reports current plan credits. None of these reports overwrites a wallet.

Individual calls return the answer and any provider-reported token counts. Per-call cache and reasoning fields depend on the service. Provider timeouts or malformed responses fail the command. A timeout can still incur charges, so check usage before repeating a call.
