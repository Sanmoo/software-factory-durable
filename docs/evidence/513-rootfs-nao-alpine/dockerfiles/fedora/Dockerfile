# Ambiente de desenvolvimento da fábrica (não é um Dockerfile de produção): Fedora com o Contrato de ambiente.
FROM fedora:43
RUN dnf -y install --setopt=install_weak_deps=False \
      bash ca-certificates gawk gh git iptables-nft moby-engine openssh-server python3 util-linux \
 && dnf clean all
