"""Runs one benchmark task through browser-use, as pinned in pyproject.toml.

The model is browser-use's evaluated setup for OpenAI reasoning models: a Pydantic AI
OpenAIResponsesModel with the stateless profile its own gateway serves gpt-6.1-sol with
(store=false, encrypted reasoning), pointed at the benchmark proxy instead of a provider.
The judge, an extra model request after the run, is off: the benchmark grades every arm itself.

Usage: python -I run_agent.py --mode=<default|ultrafast> <driver-config.json>; writes the config's
resultPath. ultrafast is the mode browser-use runs its own fast models in; off them it must be asked for.
"""

import asyncio
import json
import sys
import traceback

from pydantic_ai.models.openai import OpenAIResponsesModel
from pydantic_ai.profiles.openai import openai_model_profile
from pydantic_ai.providers.openai import OpenAIProvider

from browser_use import Agent, Browser


async def main(config: dict, mode: str) -> dict:
	profile = {**(openai_model_profile(config['model']) or {}), 'openai_responses_requires_store_false': True}
	llm = OpenAIResponsesModel(
		config['model'],
		provider=OpenAIProvider(base_url=config['endpoint']['apiUrl'], api_key=config['endpoint']['token']),
		profile=profile,
	)
	agent = Agent(
		config['task'],
		llm=llm,
		browser=Browser(
			'chromium',
			headless=config['chromium']['headless'],
			executable_path=config['chromium']['executablePath'],
		),
		reasoning=config['reasoningEffort'],
		workspace=config['workspace'],
		judge=False,
		mode=mode,
	)
	history = await agent.run(max_steps=config['maxSteps'], timeout=config['timeoutMs'] / 1000)
	final = history.final_result()
	return {
		'final': final if isinstance(final, str) else json.dumps(final) if final is not None else '',
		'status': history.status,
		'steps': history.steps,
		'error': history.error,
	}


if __name__ == '__main__':
	mode = next(arg.removeprefix('--mode=') for arg in sys.argv[1:-1] if arg.startswith('--mode='))
	with open(sys.argv[-1]) as file:
		config = json.load(file)
	try:
		result = asyncio.run(main(config, mode))
	except Exception:
		result = {'final': '', 'status': 'crashed', 'error': traceback.format_exc()}
	with open(config['resultPath'], 'w') as file:
		json.dump(result, file)
