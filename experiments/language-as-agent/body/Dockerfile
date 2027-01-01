FROM node:24-bookworm
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends sudo curl ca-certificates iproute2 procps lsb-release && rm -rf /var/lib/apt/lists/*
RUN echo 'node ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/node && chmod 440 /etc/sudoers.d/node
USER node
ENV HOME=/home/node
WORKDIR /home/node
CMD ["sleep", "infinity"]
