https://learn-mcp-step-16.mirealliora.workers.dev/mcp


## What step 16 built

- **Threat model:** `SECURITY.md` lists what we protect, who might attack it, how they could get in, and the top risks in order.
- **Token and scope checks:** the server checks who issued a token, who it is for and whether it has expired. Each tool group needs its own scope, and the person's role is checked too.
- **Sealed confirmations:** risky tools ask the user first. The confirmation is signed, tied to that person, company, tool and details, expires in 5 minutes and works once. The fallback for apps without forms can't prove a human agreed.
- **Input limits:** every tool refuses unknown fields, long text, out-of-range numbers and oversized requests.
- **Untrusted text:** names and other text written by outsiders are marked as data, not instructions.
- **Rate limits:** limits on writes and reads, and caps on sign-ups and app registrations.
- **Audit log:** one line for each tool call and each refused request, without secrets.
- **Tests:** security tests cover these, plus cross-company access, secrets in logs, and people removed or demoted mid-job.

## Practice Question

Practice: 1B, 2C, 3B, 4C, 5D, 6D, 7B, 8A, 9C, 10D, 11D, 12C, 13D, 14D, 15B

## Reflection

What I learned: I learned that telling the model "please confirm first" isn't really security. The server has to check it by itself. I also learned that a customer name or a CSV cell can try to give the AI orders, so I should treat that text as plain data.

What was hard and how I got past it: Honestly, a lot of it was just getting through the work. My internet kept dropping and that broke the long Neon test runs, so I had to run them again. I was also using a lot of tokens, and once my laptop shut down in the middle of a prompt. I also moved my tests to a new Neon project. I got through it by going back, checking where things had stopped, and carrying on from there.

What I will learn next on my own: I want to learn more about how to limit password guessing on sign-in, and how to practise changing a secret safely on a throwaway copy, because I haven't tried that yet.
