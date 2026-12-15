---
description: "The one page for the survival bot's improvement loop: the bot's live view, its survival timer per build, its signals and cost, and votes that send fixes to be written and merged."
tags:
  - minecraft
  - survival
  - improvement-loop
  - voting
authors:
  - name: Simon Guerrier
    account: simon
capabilities:
  - Shows the survival bot's first-person view with the running episode's timer on top
  - Compares builds by median time survived on the same world and difficulty
  - Reads the bot's traces and spend through an Astropods machine app
  - Counts the people who use it to set the vote threshold
  - Runs the sentinel's improvement check on the bot's traces every 15 minutes and files findings as GitHub issues
integrations:
  - anthropic
  - github
repository: github:Simwar/survival-factory
---

# Survival Factory

A frontend for [astro-mindcraft-ce](https://github.com/Simwar/astro-mindcraft-ce), a Claude bot that plays Minecraft survival.
It is the only page people open: the bot's view, the survival timer, which builds survive longest, what the bot is doing and
what it costs. Votes on findings and pull requests come next.

## Inputs

| Input | Meaning |
|---|---|
| `BOT_DEPLOYMENT_ID` | The bot's deployment, in the same account |
| `ASTRO_CLIENT_ID`, `ASTRO_CLIENT_SECRET` | A machine app with `deployment:read` |
| `GITHUB_TOKEN` | Fine-grained token on `BOT_REPO`: Issues, Pull requests and Contents, read and write |
| `BOT_REPO` | The bot's repository, `Simwar/astro-mindcraft-ce` by default |
| `ADMIN_EMAILS` | People who can overrule a vote |
| `ACTIVE_DAYS` | People seen within this many days count toward the threshold, 7 by default |
| `ALB_SIGNER` | Pins the load balancer that signs the sign-in header |
