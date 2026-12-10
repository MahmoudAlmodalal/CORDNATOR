FROM n8nio/n8n:2.46.4
USER root
WORKDIR /opt/trainer-tracking
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY src ./src
COPY nodes ./nodes
ENV N8N_CUSTOM_EXTENSIONS=/opt/trainer-tracking/nodes
USER node
WORKDIR /home/node
