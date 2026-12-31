FROM python:3.12-alpine
WORKDIR /app
COPY . .
ENV PORT=8080
EXPOSE 8080
# 监听 $PORT（Render 会自动注入自己的端口；本地 docker run 时回退 8080）
CMD ["sh", "-c", "python3 server.py --port ${PORT:-8080} --host 0.0.0.0"]
