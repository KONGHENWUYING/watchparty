FROM python:3.12-alpine
# ffmpeg：/stream 里把 MKV 转封装成 fMP4（-c:v copy，音频转 AAC），浏览器就能播 MKV 片源了
RUN apk add --no-cache ffmpeg && pip install --no-cache-dir requests
WORKDIR /app
COPY . .
ENV PORT=8080
EXPOSE 8080
# 监听 $PORT（Render 会自动注入自己的端口；本地 docker run 时回退 8080）
CMD ["sh", "-c", "python3 server.py --port ${PORT:-8080} --host 0.0.0.0"]
