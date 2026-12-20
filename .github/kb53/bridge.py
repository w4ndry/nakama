import asyncio, json, logging, os, sys
from pathlib import Path
from idb.common.types import DomainSocketAddress, HIDButtonType, VideoFormat
from idb.grpc.client import Client

root=Path(__file__).parent
socket=root/"companion.sock"
logger=logging.getLogger("kb53")
async def perform(client, action, value):
    if action == "tap":
        await client.tap(value[0]*390, value[1]*844, 0.035)
    elif action == "swipe":
        await client.swipe((round(value[0]*390),round(value[1]*844)),
            (round(value[2]*390),round(value[3]*844)), 0.25)
    elif action == "text":
        await client.text(value, layout="US")
    elif action == "backspace":
        await client.key(42, 0.035)
    elif action == "home":
        await client.button(HIDButtonType.HOME, 0.035)
    elif action == "motion":
        await client.tap(195, 212, 0.035)
    elif action == "inspect":
        version = await client.describe()
        print(json.dumps({"udid": version.udid, "screen": str(version.screen_dimensions)}), flush=True)
    else:
        raise ValueError("invalid action")
async def main():
    async with Client.build(DomainSocketAddress(str(socket)), logger, exchange_metadata=False) as client:
        expected = (root/"device").read_text().strip()
        if client.companion.udid != expected:
            raise RuntimeError("wrong simulator")
        if sys.argv[1] == "combined":
            async def frames():
                with os.fdopen(3, "wb") as output:
                    async for frame in client.stream_video(None, 12, VideoFormat.MJPEG, 0.55, 0.35):
                        output.write(frame)
                        output.flush()

            async def commands():
                while line := await asyncio.to_thread(sys.stdin.readline):
                    try:
                        action, payload = json.loads(line)
                        await asyncio.wait_for(perform(client, action, payload), timeout=7)
                        print('{"ok":true}', flush=True)
                    except Exception as error:
                        print(json.dumps({"ok":False,"error":str(error)}), flush=True)

            async with asyncio.TaskGroup() as tasks:
                tasks.create_task(frames())
                tasks.create_task(commands())
        else:
            await asyncio.wait_for(perform(client,sys.argv[1],json.loads(sys.argv[2])),timeout=5)
asyncio.run(main())
