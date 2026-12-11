FROM node:18-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends adb aapt unzip git python3 make g++ && rm -rf /var/lib/apt/lists/*
WORKDIR /opt
RUN git clone https://github.com/NetrisTV/ws-scrcpy.git && cd ws-scrcpy && git checkout cd6cea6ebde17af6685c2b325183fc24bef9d52b && npm install && npm run dist && cd dist && npm install --omit=dev
# ws-scrcpy's built-in defaults are 0.5 Mbit/s, 24 fps, 480x480. Use the box's full 1080p picture at 30 fps
# (its encoder tops out around 35 fps), with a keyframe every 2 s so the stream recovers quickly.
# Fails the build if the pattern changed.
RUN B=/opt/ws-scrcpy/dist/public/bundle.js && \
    sed -E -i 's/bitrate:524288,maxFps:24,iFrameInterval:5,bounds:new ([a-z])\.default\(480,480\)/bitrate:8388608,maxFps:30,iFrameInterval:2,bounds:new \1.default(1920,1080)/g' $B && \
    test "$(grep -c 'bitrate:8388608,maxFps:30' $B)" -ge 1
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh
EXPOSE 8080
ENTRYPOINT ["/entrypoint.sh"]
