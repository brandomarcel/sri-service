"""Valida un XML contra un XSD con lxml (solo pruebas).

Uso: python -I validate-xsd.py <schema.xsd> <documento.xml>
Imprime JSON {"valid": bool, "errors": [...]} y sale con 0; sale con 3 si lxml no está disponible.
"""
import json
import sys

try:
    from lxml import etree
except ImportError:  # pragma: no cover
    print(json.dumps({"valid": False, "errors": ["lxml no disponible"]}))
    sys.exit(3)


def main() -> int:
    schema_path, document_path = sys.argv[1], sys.argv[2]
    parser = etree.XMLParser(no_network=True, resolve_entities=False)
    schema = etree.XMLSchema(etree.parse(schema_path))
    document = etree.parse(document_path, parser)
    valid = schema.validate(document)
    errors = [f"{e.line}:{e.column} {e.message}" for e in schema.error_log]
    print(json.dumps({"valid": bool(valid), "errors": errors}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
