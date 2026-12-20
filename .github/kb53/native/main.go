// Spike client for the pinned idb v1.8.0 proto/idb.proto.
// The field numbers below are limited to Connect, HID, and VideoStream.
package main

import (
    "bufio"
    "context"
    "encoding/json"
    "errors"
    "fmt"
    "io"
    "math"
    "os"
    "strings"
    "time"

    "google.golang.org/grpc"
    "google.golang.org/grpc/credentials/insecure"
    "google.golang.org/protobuf/encoding/protowire"
)

type message []byte
type codec struct{}

func (codec) Name() string { return "proto" }
func (codec) Marshal(v any) ([]byte,error) { return []byte(*v.(*message)),nil }
func (codec) Unmarshal(b []byte,v any) error {
    dst:=v.(*message)
    *dst=append((*dst)[:0],b...)
    return nil
}

func bytesField(n protowire.Number, value []byte) message {
    return protowire.AppendBytes(protowire.AppendTag(nil,n,protowire.BytesType),value)
}
func intField(n protowire.Number, value uint64) message {
    return protowire.AppendVarint(protowire.AppendTag(nil,n,protowire.VarintType),value)
}
func doubleField(n protowire.Number, value float64) message {
    return protowire.AppendFixed64(protowire.AppendTag(nil,n,protowire.Fixed64Type),math.Float64bits(value))
}
func field(data []byte, n protowire.Number) []byte {
    for len(data)>0 {
        number,kind,offset:=protowire.ConsumeTag(data)
        if offset<0 { return nil }
        data=data[offset:]
        if number==n && kind==protowire.BytesType {
            value,size:=protowire.ConsumeBytes(data)
            if size<0 { return nil }
            return value
        }
        size:=protowire.ConsumeFieldValue(number,kind,data)
        if size<0 { return nil }
        data=data[size:]
    }
    return nil
}

const service="/idb.CompanionService/"

func video(ctx context.Context, conn *grpc.ClientConn, output io.Writer) error {
    stream,err:=conn.NewStream(ctx,&grpc.StreamDesc{ClientStreams:true,ServerStreams:true},service+"video_stream")
    if err!=nil { return err }
    start:=append(intField(2,15),intField(3,2)...)
    start=append(start,doubleField(4,0.55)...)
    start=append(start,doubleField(5,0.35)...)
    request:=bytesField(1,start)
    if err:=stream.SendMsg(&request); err!=nil { return err }
    for {
        var reply message
        if err:=stream.RecvMsg(&reply); err!=nil { return err }
        if chunk:=field(field(reply,2),2); len(chunk)>0 {
            if _,err:=output.Write(chunk); err!=nil { return err }
        }
    }
}

func press(action message) []message {
    down:=bytesField(1,action)
    up:=append(bytesField(1,action),intField(2,1)...)
    return []message{bytesField(1,down),bytesField(3,doubleField(1,0.035)),bytesField(1,up)}
}

func events(action string, payload json.RawMessage) ([]message,error) {
    switch action {
    case "tap":
        var point []float64
        if json.Unmarshal(payload,&point)!=nil || len(point)!=2 ||
            point[0]<0 || point[0]>1 || point[1]<0 || point[1]>1 {
            return nil,errors.New("invalid tap")
        }
        location:=append(doubleField(1,point[0]*390),doubleField(2,point[1]*844)...)
        return press(bytesField(1,bytesField(1,location))),nil
    case "text":
        var value string
        if json.Unmarshal(payload,&value)!=nil || len(value)==0 || len(value)>256 {
            return nil,errors.New("invalid text")
        }
        text:=append(bytesField(1,[]byte(value)),bytesField(2,[]byte("US"))...)
        return []message{bytesField(9,text)},nil
    case "backspace":
        return press(bytesField(3,intField(1,42))),nil
    }
    return nil,errors.New("unknown action")
}

func send(ctx context.Context, conn *grpc.ClientConn, action string, payload json.RawMessage) error {
    request,err:=events(action,payload)
    if err!=nil { return err }
    limited,cancel:=context.WithTimeout(ctx,7*time.Second)
    defer cancel()
    stream,err:=conn.NewStream(limited,&grpc.StreamDesc{ClientStreams:true},service+"hid")
    if err!=nil { return err }
    for _,event:=range request {
        if err:=stream.SendMsg(&event); err!=nil { return err }
    }
    if err:=stream.CloseSend(); err!=nil { return err }
    var reply message
    return stream.RecvMsg(&reply)
}

func commands(ctx context.Context, conn *grpc.ClientConn) error {
    scanner:=bufio.NewScanner(os.Stdin)
    scanner.Buffer(make([]byte,1024),4096)
    replies:=json.NewEncoder(os.Stdout)
    for scanner.Scan() {
        var command []json.RawMessage
        var action string
        var err error
        if json.Unmarshal(scanner.Bytes(),&command)!=nil || len(command)!=2 ||
            json.Unmarshal(command[0],&action)!=nil {
            err=errors.New("invalid input message")
        } else {
            err=send(ctx,conn,action,command[1])
        }
        reply:=map[string]any{"ok":err==nil}
        if err!=nil { reply["error"]=err.Error() }
        if err:=replies.Encode(reply); err!=nil { return err }
    }
    return scanner.Err()
}

func run() error {
    if len(os.Args)!=4 || (os.Args[1]!="combined" && os.Args[1]!="inspect" && os.Args[1]!="input") {
        return errors.New("usage: bridge combined|inspect|input socket udid")
    }
    conn,err:=grpc.NewClient("unix://"+os.Args[2],grpc.WithTransportCredentials(insecure.NewCredentials()),
        grpc.WithDefaultCallOptions(grpc.ForceCodec(codec{}),grpc.MaxCallRecvMsgSize(2*1024*1024)))
    if err!=nil { return err }
    defer conn.Close()
    ctx,cancel:=context.WithCancel(context.Background())
    defer cancel()
    connect,finish:=context.WithTimeout(ctx,10*time.Second)
    empty,reply:=message{},message{}
    err=conn.Invoke(connect,service+"connect",&empty,&reply)
    finish()
    if err!=nil { return err }
    if !strings.EqualFold(string(field(field(reply,1),1)),os.Args[3]) { return errors.New("companion target mismatch") }
    if os.Args[1]=="inspect" { fmt.Println("Companion target verified"); return nil }
    if os.Args[1]=="input" { return commands(ctx,conn) }
    output:=os.NewFile(3,"frames")
    if output==nil { return errors.New("missing frame pipe") }
    defer output.Close()
    done:=make(chan error,2)
    go func(){ done<-video(ctx,conn,output) }()
    go func(){ done<-commands(ctx,conn) }()
    err=<-done
    if errors.Is(err,io.EOF) { return nil }
    return err
}

func main(){
    if err:=run(); err!=nil {
        fmt.Fprintln(os.Stderr,err)
        os.Exit(1)
    }
}
