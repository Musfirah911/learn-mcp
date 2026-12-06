https://learn-mcp-step-02.mirealliora.workers.dev/mcp

What I learned: The model picks tools only from their names, descriptions and schemas, and notes must live in KV because many copies of the Worker answer calls.
What was hard and how I got past it: ChatGPT kept answering from its own memory instead of my server. I fixed it by switching the connector on in each new chat and checking against a note saved from Claude.
What I will learn next on my own: Tool annotations, and why Claude didn't ask before deleting a note.