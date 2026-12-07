"""Trim services and tools unused by synthetic CI from the pinned Venus Dockerfile."""
import pathlib
import re
import sys


def prepare(source):
    source, count = re.subn(r'(?s)# Build dbus-spy\n.*?(?=# Compile html5 app\n)', '', source, count=1)
    spy_copy = 'COPY --from=dbus-spy /root/dbus-spy/software/dbus-spy /usr/local/bin/dbus-spy'
    spy_packages = 'RUN apt-get install -y --no-install-recommends libqt6core6t64 libqt6dbus6t64 libqt6xml6t64 libncurses6'
    if count != 1 or source.count(spy_copy) != 1 or source.count(spy_packages) != 1:
        raise ValueError('Pinned Venus Dockerfile dbus-spy patterns not found')
    source = source.replace(spy_copy + '\n', '').replace(spy_packages + '\n', '')

    source, count = re.subn(r'(?s)# Compile html5 app.*?RUN npm run build\s*', '', source, count=1)
    html_copy = 'COPY --from=html5-app ./dist/ /var/www/venus_app/'
    if count != 1 or source.count(html_copy) != 1:
        raise ValueError('Pinned Venus Dockerfile HTML5 pattern not found')
    source = source.replace(html_copy, 'RUN mkdir -p /var/www/venus_app', 1)

    # The synthetic stack uses its own Mosquitto, and Victron traffic uses D-Bus over TCP.
    source, stages = re.subn(r'(?s)# Build flashmq\n.*?(?=# Venus-docker build\n)', '', source, count=1)
    source, copies = re.subn(r'(?m)^COPY (?:--from=(?:dbus-)?flashmq .*|flashmq\.conf .*)\n', '', source)
    service_copy = 'COPY service /service\n'
    if stages != 1 or copies != 3 or source.count(service_copy) != 1:
        raise ValueError('Pinned Venus Dockerfile FlashMQ patterns not found')
    source = source.replace(service_copy, service_copy + 'RUN rm -r /service/flashmq\n', 1)

    mirror_setup = r'''ARG UBUNTU_MIRROR
RUN if [ -n "$UBUNTU_MIRROR" ]; then \
      sources=/etc/apt/sources.list.d/ubuntu.sources; \
      grep -Fq 'http://archive.ubuntu.com/ubuntu' "$sources" || { echo "Ubuntu archive source pattern missing" >&2; exit 1; }; \
      grep -Fq 'http://security.ubuntu.com/ubuntu' "$sources" || { echo "Ubuntu security source pattern missing" >&2; exit 1; }; \
      sed -i -e "s|http://archive.ubuntu.com/ubuntu|${UBUNTU_MIRROR%/}|g" \
        -e "s|http://security.ubuntu.com/ubuntu|${UBUNTU_MIRROR%/}|g" "$sources"; \
    fi'''
    source, stages = re.subn(
        r'(?m)^FROM ubuntu:24\.04(?: AS [^\n]+)?$', lambda match: match[0] + '\n' + mirror_setup, source
    )
    source, apt = re.subn(r'\bapt-get (update|install)\b', r'apt-get -o Acquire::Retries=5 -o Acquire::http::Timeout=30 \1', source)
    if stages != 1 or apt < 4:
        raise ValueError('Pinned Venus Dockerfile Ubuntu stages or apt patterns not found')
    return source


if __name__ == '__main__':
    dockerfile = pathlib.Path(sys.argv[1])
    dockerfile.write_text(prepare(dockerfile.read_text()))
